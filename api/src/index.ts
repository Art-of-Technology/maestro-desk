// Sentry must initialise before anything else loads. DSN-gated, so this is a
// no-op until SENTRY_DSN is set (see lib/instrument.ts).
import { captureException, flushSentry } from './lib/instrument.js';
import { safeError, requestDiagnostic, requestLogger } from './lib/diagnostics.js';
import { sendOpsAlert } from './lib/alert.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { HTTPException } from 'hono/http-exception';
import { env, isVercelPreview, PREVIEW_SPA_ORIGIN_RE } from './lib/env.js';
import { auth } from './lib/auth.js';
import { authRateLimit } from './lib/auth-rate-limit.js';
import { health } from './routes/health.js';
import { files } from './routes/files.js';
import { me } from './routes/me.js';
import { workspace } from './routes/workspace.js';
import { emailBranding } from './routes/email-branding.js';
import { emailDomains } from './routes/email-domains.js';
import { savedSearches } from './routes/saved-searches.js';
import { kbSavedFilters } from './routes/kb-saved-filters.js';
import { kbQuality } from './routes/kb-quality.js';
import { knowledgeGaps } from './routes/knowledge-gaps.js';
import { activity } from './routes/activity.js';
import { tickets } from './routes/tickets.js';
import { triage } from './routes/triage.js';
import { ai } from './routes/ai.js';
import { webhooks } from './routes/webhooks.js';
import { god } from './routes/god.js';
import { maestro } from './routes/maestro.js';
import { whoami } from './routes/whoami.js';
import { customers } from './routes/customers.js';
import { agents } from './routes/agents.js';
import { inbox } from './routes/inbox.js';
import { channels } from './routes/channels.js';
import { slaPolicies } from './routes/sla-policies.js';
import { tags } from './routes/tags.js';
import { macros } from './routes/macros.js';
import { kb } from './routes/kb.js';
import { knowledgeSources } from './routes/knowledge-sources.js';
import { cannedResponses } from './routes/canned-responses.js';
import { ticketTemplates } from './routes/ticket-templates.js';
import { ticketStatuses } from './routes/ticket-statuses.js';
import { customFields } from './routes/custom-fields.js';
import { assignRules } from './routes/assign-rules.js';
import { triageRules } from './routes/triage-rules.js';
import { templateRules } from './routes/template-rules.js';
import { roles } from './routes/roles.js';
import { customValues } from './routes/custom-values.js';
import { publicRoutes } from './routes/public.js';
import { integrations } from './routes/integrations.js';
import { presence } from './routes/presence.js';
import { push } from './routes/push.js';
import { categories } from './routes/categories.js';
import { pubby } from './routes/pubby.js';
import { cron } from './routes/cron.js';
import { reports } from './routes/reports.js';

const app = new Hono();

// Browser origins allowed to call the AUTHENTICATED agent API + /api/auth/*.
// The agent SPA is served from APP_BASE_URL (https://app.respovia.com in
// prod, http://localhost:5173 in dev). On PREVIEW deployments only (staging —
// see isVercelPreview), PR-preview SPA origins under this team's *.vercel.app
// namespace are also allowed, so features are verifiable from the preview link
// (web/js/api-base.js points those hosts at the staging API). Production CORS
// is unchanged. Note this is defense-in-depth, not the auth boundary — the SPA
// authenticates with bearer tokens in sessionStorage, not ambient cookies, so
// a cross-origin page can't replay credentials regardless. Better Auth's own
// trustedOrigins (lib/auth.ts) separately guards /api/auth/*.
const AGENT_ORIGINS = [env.APP_BASE_URL, 'http://localhost:5173'];

// A request gets the OPEN CORS policy only when its path unambiguously lives
// under /api/v1/public/. We decode once and reject any '..' (or an undecodable
// path) so an encoded-slash trick like `/api/v1/public/..%2Ftickets` — which
// keeps the literal prefix but isn't really a public route — can't smuggle a
// request into the open branch. Anything ambiguous falls through to the locked
// allowlist, which is the safe default.
function isPublicApiPath(rawPath: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (path.includes('..')) return false;
  return path.startsWith('/api/v1/public/');
}

app.use('*', requestLogger);
app.use('*', cors({
  origin: (origin, c) => {
    // Public/portal API is intentionally open: it's unauthenticated and is
    // embedded on arbitrary verified white-label brand domains (resolved via
    // workspaces.portal_custom_domain), which we can't enumerate ahead of time.
    if (isPublicApiPath(c.req.path)) return origin || '*';
    // Authenticated agent API + auth: reflect only allowlisted origins; an
    // empty return omits Access-Control-Allow-Origin so the browser blocks it.
    if (AGENT_ORIGINS.includes(origin)) return origin;
    // Preview deployments additionally reflect PR-preview SPA origins. The
    // flag is read here (request time), not hoisted into AGENT_ORIGINS, so
    // tests can toggle it via mock.module.
    if (isVercelPreview && PREVIEW_SPA_ORIGIN_RE.test(origin)) return origin;
    return '';
  },
  allowHeaders: ['Authorization', 'Content-Type', 'X-Workspace-Id', 'X-Brand-Id'],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
}));

// Security headers (advisory #8). nosniff + frame-deny + HSTS + a tight CSP.
// The only HTML this API serves is the unsubscribe page (inline styles, no
// scripts), so `default-src 'none'` + inline styles is safe; every other
// response is JSON (CSP is inert on fetched JSON). The cross-origin isolation
// headers (CORP/COEP/COOP) are DISABLED so they can't constrain the
// deliberately CORS-open white-label portal API (/api/v1/public/*).
app.use('*', secureHeaders({
  xFrameOptions: 'DENY',
  xContentTypeOptions: 'nosniff',
  referrerPolicy: 'no-referrer',
  strictTransportSecurity: 'max-age=31536000; includeSubDomains',
  contentSecurityPolicy: {
    defaultSrc: ["'none'"],
    styleSrc: ["'unsafe-inline'"],
    frameAncestors: ["'none'"],
    baseUri: ["'none'"],
  },
  crossOriginResourcePolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
}));

// Better Auth handler (migration to Neon — Step 2). Serves sign-in, session,
// and account endpoints under /api/auth/*. Mounted before the v1 routes; the
// v1 auth middleware will verify Better Auth sessions once the cutover lands.
// authRateLimit runs first to throttle the credential / reset-email POSTs
// (brute-force + reset-bombing protection — advisory #5).
app.use('/api/auth/*', authRateLimit);
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));

app.route('/api/v1/health', health);
app.route('/api/v1/me', me);
app.route('/api/v1/workspace', workspace);
app.route('/api/v1/ai', ai);
app.route('/api/v1/email-branding', emailBranding);
app.route('/api/v1/email-domains', emailDomains);
app.route('/api/v1/saved-searches', savedSearches);
app.route('/api/v1/kb-saved-filters', kbSavedFilters);
app.route('/api/v1/kb-quality', kbQuality);
app.route('/api/v1/knowledge-gaps', knowledgeGaps);
app.route('/api/v1/whoami', whoami);
app.route('/api/v1/tickets', tickets);
app.route('/api/v1/tickets/:id/triage', triage);
app.route('/api/v1/customers', customers);
app.route('/api/v1/agents', agents);
app.route('/api/v1/inbox', inbox);
app.route('/api/v1/channels', channels);
app.route('/api/v1/sla-policies', slaPolicies);
app.route('/api/v1/tags', tags);
app.route('/api/v1/macros', macros);
app.route('/api/v1/categories', categories);
app.route('/api/v1/kb-articles', kb);
app.route('/api/v1/knowledge-sources', knowledgeSources);
app.route('/api/v1/files', files);
app.route('/api/v1/canned-responses', cannedResponses);
app.route('/api/v1/ticket-templates', ticketTemplates);
app.route('/api/v1/ticket-statuses', ticketStatuses);
app.route('/api/v1/custom-fields', customFields);
app.route('/api/v1/assign-rules', assignRules);
app.route('/api/v1/triage-rules', triageRules);
app.route('/api/v1/template-rules', templateRules);
app.route('/api/v1/roles', roles);
app.route('/api/v1/custom-values', customValues);
app.route('/api/v1/public', publicRoutes);
app.route('/api/v1/integrations', integrations);
app.route('/api/v1/presence', presence);
app.route('/api/v1/push', push);
app.route('/api/v1/pubby', pubby);
app.route('/api/v1/cron', cron);
app.route('/api/v1/reports', reports);
app.route('/api/v1/activity', activity);
app.route('/api/v1/webhooks', webhooks);
app.route('/api/v1/god', god);
app.route('/api/v1/maestro', maestro);

app.onError(async (err, c) => {
  const dbError = err as Error & { code?: string; constraint_name?: string };
  if (dbError.constraint_name === 'ticket_status_survey_in_progress') return c.json({ error: 'A survey is being sent. Try changing status once it finishes.' }, 409);
  if (dbError.constraint_name === 'ticket_status_unavailable') return c.json({ error: 'This ticket status is unavailable. Reload the status options.' }, 400);
  if (dbError.constraint_name === 'customer_erased') {
    return c.json({ error: 'This record changed or its personal data was erased. Reload before trying again.' }, 409);
  }
  if (dbError.code === '55P03') {
    return c.json({ error: 'This record is busy. Reload and try again.' }, 409);
  }
  if (err instanceof HTTPException) {
    // Expected 4xx — not an incident, never reported.
    // - A custom Response always wins untouched: it may carry mandated
    //   headers (WWW-Authenticate, Retry-After) or a deliberate body.
    // - Other sub-500s are shaped as JSON {error} so the SPA can show the
    //   actual reason (HTTP/2 has no status text — a text body used to reach
    //   agents as a bare "HTTP 400").
    // - 5xx get a GENERIC body: their messages can wrap internal detail
    //   (upstream URLs, DB error text) that must not ship over the wire at
    //   all — Hono's default would render the message as the text body.
    //   Routes that intend user-facing 5xx copy return c.json directly.
    if (err.res) return err.getResponse();
    if (err.status < 500) return c.json({ error: err.message || 'Request failed' }, err.status);
    return c.json({ error: 'Server error' }, err.status);
  }
  // Report only safe diagnostic fields; raw errors can contain customer data.
  captureException(err);
  console.error('Unhandled error:', safeError(err));
  // Live alert (no-op until a channel is configured; best-effort — never throws).
  // De-duplicate by registered route and safe error type, never request data.
  const diagnostic = safeError(err);
  const { route, method } = requestDiagnostic(c);
  const name = diagnostic.type;
  await sendOpsAlert({
    signature: `api-error:${method}:${route}:${name}`,
    severity: 'critical',
    title: `Unhandled API error: ${name} at ${method} ${route}`,
    detail: JSON.stringify(diagnostic),
  });
  // Flush before the serverless function can freeze, so the event isn't lost.
  await flushSentry();
  return c.json({ error: 'Internal server error' }, 500);
});

app.notFound((c) => c.json({ error: 'Not found' }, 404));

// Hosting (Step 6): export the Hono app as the default. Vercel auto-detects
// this (`src/index.ts` + `export default app`) and turns the routes into
// serverless functions — no Bun.serve, no always-on process. The background
// workers do NOT run here: on Vercel they're driven by Vercel Cron
// (routes/cron.ts) + inline delivery (lib/outgoing-webhooks waitUntil); for
// local Bun dev, src/dev.ts wraps this app in Bun.serve and starts the
// in-process workers.
export default app;
