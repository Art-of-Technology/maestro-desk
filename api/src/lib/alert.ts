import { safeError } from './diagnostics.js';
// Live ops-alert fan-out. When something critical happens — an audit-chain
// tamper, an unhandled API error, a failed cron — sendOpsAlert pushes a message
// to every configured channel (email via Postmark, Slack via incoming webhook).
//
// Three properties make this safe to call from anywhere, including error paths:
//   1. Env-gated per channel. Email needs Postmark + ALERT_EMAIL_TO; Slack needs
//      SLACK_ALERT_WEBHOOK_URL. With neither set, sendOpsAlert is a no-op — like
//      the Sentry DSN gate, turning it on is pure config.
//   2. De-duplicated. claim_ops_alert (Postgres) collapses a storm of the same
//      signature into one message per cooldown, so a failing route can't email
//      you hundreds of times. Fails OPEN: a dedup outage never silences alerts —
//      but it falls back to an in-process limiter with the same cooldown, so a
//      DATABASE outage (which breaks the claim itself) can't turn every failing
//      cron tick into its own email. A process-wide hourly ceiling backstops
//      both paths.
//   3. Best-effort + bounded. Every delivery is wrapped in a timeout and its own
//      try/catch; a channel failure is logged, never thrown. Alerting must not
//      take down the thing that triggered it.
//
// PII rule: the `detail` passed in MUST NOT contain player/customer PII. These
// messages land in inboxes and Slack — keep them to fixed event names, safe error codes and counts.

import { env } from './env.js';
import { getDb } from './db.js';
import { sendEmail, isPostmarkConfigured } from './postmark-outbound.js';

export type AlertSeverity = 'critical' | 'warning';

export interface OpsAlert {
  // Stable de-dup key — same signature within the cooldown collapses to one
  // message. Build it from kind + location, never from volatile data.
  signature: string;
  title: string;   // one-line summary → email subject / Slack header
  detail: string;  // body; NO player/customer PII
  severity?: AlertSeverity;
}
const COOLDOWN_SECONDS = 3600;   // at most one message per signature per hour
const DELIVERY_TIMEOUT_MS = 5000;
// Hard ceiling on messages per window across ALL signatures, whether or not
// the database limiter is healthy. Once it is reached, one "cap reached" notice
// goes out and everything else is dropped until the window rolls over.
// Per-route API-error alerts (one signature per failing route, so a bad deploy
// can mint dozens) may only use part of it, so they can't crowd out the fixed,
// rarer alerts (audit tamper, platform sender rejected, cron failures).
// Known limit: this state is per process, so a restart starts a fresh window.
const GLOBAL_CAP_PER_WINDOW = 20;
const API_ERROR_CAP_PER_WINDOW = 10;
const GLOBAL_WINDOW_MS = 3600_000;
const FALLBACK_MAX_SIGNATURES = 500;

// ── In-process limiter state (per API process; resets on restart) ───────────
let now: () => number = Date.now;
const fallbackClaims = new Map<string, { lastSent: number; suppressed: number }>();
const freshWindow = (start: number) => ({ start, sent: 0, apiErrorSent: 0, noticeSent: false });
let capWindow = freshWindow(0);

// Same contract as claim_ops_alert, held in memory. Used only when the Postgres
// claim throws. The first occurrence of a signature always sends.
function claimInMemory(signature: string): { shouldSend: boolean; suppressedSince: number } {
  const t = now();
  const cooldownMs = COOLDOWN_SECONDS * 1000;
  const entry = fallbackClaims.get(signature);
  if (entry && t - entry.lastSent < cooldownMs) {
    entry.suppressed += 1;
    return { shouldSend: false, suppressedSince: 0 };
  }
  if (!entry && fallbackClaims.size >= FALLBACK_MAX_SIGNATURES) {
    for (const [key, value] of fallbackClaims) {
      if (t - value.lastSent >= cooldownMs) fallbackClaims.delete(key);
    }
    // Still full of live entries: evict the oldest (Map keeps insertion order).
    while (fallbackClaims.size >= FALLBACK_MAX_SIGNATURES) {
      const oldest = fallbackClaims.keys().next().value;
      if (oldest === undefined) break;
      fallbackClaims.delete(oldest);
    }
  }
  // Re-insert so insertion order tracks recency of the last send.
  fallbackClaims.delete(signature);
  fallbackClaims.set(signature, { lastSent: t, suppressed: 0 });
  return { shouldSend: true, suppressedSince: entry?.suppressed ?? 0 };
}

const isApiError = (signature: string) => signature.startsWith('api-error:');

// Reserve a send slot BEFORE the dedup claim: a capped alert must not be
// stamped as "sent" by the claim, or it would stay silent for a full cooldown
// after the cap lifts (and a one-shot alert would be lost for good).
// Returns the window the slot belongs to, or null when capped.
function reserveSlot(signature: string): { start: number } | null {
  const t = now();
  if (capWindow.sent === 0 || t - capWindow.start >= GLOBAL_WINDOW_MS) capWindow = freshWindow(t);
  const apiError = isApiError(signature);
  if (capWindow.sent >= GLOBAL_CAP_PER_WINDOW) return null;
  if (apiError && capWindow.apiErrorSent >= API_ERROR_CAP_PER_WINDOW) return null;
  capWindow.sent += 1;
  if (apiError) capWindow.apiErrorSent += 1;
  return { start: capWindow.start };
}

// Give a reserved slot back when the dedup claim suppressed the alert.
function releaseSlot(slot: { start: number }, signature: string): void {
  if (capWindow.start !== slot.start) return; // window already rolled over
  capWindow.sent = Math.max(0, capWindow.sent - 1);
  if (isApiError(signature)) capWindow.apiErrorSent = Math.max(0, capWindow.apiErrorSent - 1);
}

// One notice per window. Marked sent only if a channel actually accepted it,
// so a failed notice is retried by the next capped alert.
async function sendCapNotice(): Promise<void> {
  if (capWindow.noticeSent) return;
  const window = capWindow;
  window.noticeSent = true; // set before awaiting so concurrent callers don't double-send
  const resumeAt = new Date(window.start + GLOBAL_WINDOW_MS).toISOString().slice(11, 16);
  const title = 'Alert cap reached — some alerts are being suppressed';
  const notice =
    `The hourly ops-alert limit was reached. Alerts over the limit are suppressed until ${resumeAt} UTC. ` +
    `Check the API logs for what is still failing.`;
  const results = await Promise.all([
    deliverEmail('critical', title, notice),
    deliverSlack('critical', title, notice),
  ]);
  if (!results.some(Boolean)) window.noticeSent = false;
}

// Test seams: inject a clock and clear the in-process limiter between tests.
export function __setAlertClockForTests(clock: (() => number) | null): void {
  now = clock ?? Date.now;
}
export function __resetAlertLimiterForTests(): void {
  fallbackClaims.clear();
  capWindow = freshWindow(0);
}

export function alertingConfigured(): boolean {
  return Boolean((isPostmarkConfigured() && env.ALERT_EMAIL_TO) || env.SLACK_ALERT_WEBHOOK_URL);
}

export async function sendOpsAlert(alert: OpsAlert): Promise<void> {
  if (!alertingConfigured()) return;

  const slot = reserveSlot(alert.signature);
  if (!slot) {
    console.warn('[alert] hourly alert cap reached, dropping:', alert.signature);
    await sendCapNotice();
    return;
  }

  let shouldSend = true;
  let suppressedSince = 0;
  try {
    const sql = getDb();
    const rows = await sql<{ should_send: boolean; suppressed_since: number }[]>`
      select should_send, suppressed_since from claim_ops_alert(${alert.signature}, ${COOLDOWN_SECONDS})
    `;
    shouldSend = rows[0]?.should_send ?? true;
    suppressedSince = rows[0]?.suppressed_since ?? 0;
  } catch (err) {
    // Fail open — a dedup outage must not swallow a real alert — but through
    // the in-process limiter, so the outage can't become an email storm.
    console.warn('[alert] dedup claim failed, using in-process limiter:', safeError(err));
    ({ shouldSend, suppressedSince } = claimInMemory(alert.signature));
  }
  if (!shouldSend) {
    releaseSlot(slot, alert.signature);
    return;
  }

  const severity = alert.severity ?? 'critical';
  let body = alert.detail;
  if (suppressedSince > 0) {
    body += `\n\n(${suppressedSince} more occurrence(s) of this alert were suppressed in the previous hour.)`;
  }

  await Promise.allSettled([
    deliverEmail(severity, alert.title, body),
    deliverSlack(severity, alert.title, body),
  ]);
}

function envName(): string {
  return env.SENTRY_ENVIRONMENT || process.env.VERCEL_ENV || 'local';
}

// Both deliver* helpers resolve true only when the channel accepted the message.
async function deliverEmail(severity: AlertSeverity, title: string, body: string): Promise<boolean> {
  if (!isPostmarkConfigured() || !env.ALERT_EMAIL_TO) return false;
  try {
    await withTimeout(
      sendEmail({
        to: env.ALERT_EMAIL_TO,
        subject: `[respovia ${severity}] ${title}`,
        textBody: `${body}\n\n— respovia ops alerts (${envName()})`,
        fromEmail: env.POSTMARK_OUTBOUND_FROM,
        fromName: 'respovia alerts',
      }),
      DELIVERY_TIMEOUT_MS,
    );
    return true;
  } catch (err) {
    console.error('[alert] email delivery failed:', safeError(err));
    return false;
  }
}

async function deliverSlack(severity: AlertSeverity, title: string, body: string): Promise<boolean> {
  const url = env.SLACK_ALERT_WEBHOOK_URL;
  if (!url) return false;
  const emoji = severity === 'critical' ? ':rotating_light:' : ':warning:';
  try {
    const res = await withTimeout(
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `${emoji} *[${envName()}] ${title}*\n${body}` }),
      }),
      DELIVERY_TIMEOUT_MS,
    );
    if (!res.ok) console.error(`[alert] slack webhook returned HTTP ${res.status}`);
    return res.ok;
  } catch (err) {
    console.error('[alert] slack delivery failed:', safeError(err));
    return false;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}
