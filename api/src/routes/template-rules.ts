import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission, checkTicketAccess } from '../lib/role-permissions.js';
import { getDb } from '../lib/db.js';
import { previousReplyMaterial } from '../lib/previous-replies.js';
import { DETAILS, MAX_PHRASES, MAX_TEMPLATE_TEXT, detectDetails, replacedText, type TemplateRuleSettings } from '../lib/template-details.js';

// Rules for "Save as template": which details are swapped for placeholders,
// what is always kept, and the brand's own phrases. No AI is involved.
// Reading and trying the rules needs tools.templates; changing them is brand
// configuration (admin.inboxes), like triage rules. Every query is scoped to
// the caller's brand.
export const templateRules = new Hono();

templateRules.use('*', requireAuth);
templateRules.use('*', async (c, next) => {
  const denied = await requirePermission(c, 'tools.templates');
  return denied ?? next();
});

const Phrase = z.string().trim().min(2).max(200);
// Built-in placeholders the app fills in by itself are not offered for the
// brand's own phrases, so a game is never filled in with the customer's name.
const RESERVED = new Set<string>(DETAILS);
const Settings = z.object({
  disabled: z.array(z.enum(DETAILS)).max(DETAILS.length),
  keep: z.array(Phrase.min(3)).max(MAX_PHRASES),
  replace: z.array(z.object({
    phrase: Phrase,
    placeholder: z.string().regex(/^[a-z][a-z0-9_]{0,29}$/, 'Use lowercase letters, numbers and underscores.'),
  }).strict()).max(MAX_PHRASES),
}).strict();
// `version` is the one the admin's page loaded (0: never saved). A save from
// an older copy is refused, so one admin's change cannot erase another's.
const Save = Settings.extend({ version: z.number().int().min(0) }).strict();
const Preview = z.object({
  text: z.string().min(1).max(MAX_TEMPLATE_TEXT),
  // Without a ticket this is "Try some text" on the settings page.
  ticketId: z.string().uuid().optional(),
}).strict();

const tidy = (value: string) => value.trim().replace(/\s+/g, ' ');
function unique<T>(items: T[], key: (item: T) => string) {
  const seen = new Set<string>();
  return items.filter(item => { const k = key(item).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
function normalise(input: z.infer<typeof Settings>): TemplateRuleSettings {
  return {
    disabled: [...new Set(input.disabled)],
    keep: unique(input.keep.map(tidy), k => k),
    replace: unique(input.replace.map(r => ({ phrase: tidy(r.phrase), placeholder: r.placeholder })), r => r.phrase),
  };
}

export async function loadTemplateRuleSettings(workspaceId: string): Promise<TemplateRuleSettings & { version: number }> {
  const sql = getDb();
  const [row] = await sql`select disabled_details, keep_phrases, replace_rules, version from template_rule_settings where workspace_id = ${workspaceId}`;
  // Stored values were validated when saved; read them defensively all the same.
  const replace = Array.isArray(row?.replace_rules) ? row.replace_rules.filter((r: any) =>
    typeof r?.phrase === 'string' && typeof r?.placeholder === 'string' && /^[a-z][a-z0-9_]{0,29}$/.test(r.placeholder)) : [];
  return { disabled: row?.disabled_details || [], keep: row?.keep_phrases || [], replace, version: row?.version ?? 0 };
}

templateRules.get('/', async (c) => {
  const { version, ...settings } = await loadTemplateRuleSettings(c.get('workspaceId'));
  return c.json({ settings, version, details: DETAILS });
});

templateRules.put('/', async (c) => {
  const denied = await requirePermission(c, 'admin.inboxes');
  if (denied) return denied;
  const parsed = Save.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const { version, ...input } = parsed.data;
  const settings = normalise(input);
  const reserved = settings.replace.find(r => RESERVED.has(r.placeholder));
  if (reserved) return c.json({ error: `{${reserved.placeholder}} is a built-in placeholder. Choose another name, such as {game}.` }, 400);
  const sql = getDb(), workspaceId = c.get('workspaceId');
  const [saved] = version === 0
    ? await sql`insert into template_rule_settings (workspace_id, disabled_details, keep_phrases, replace_rules, updated_by)
        values (${workspaceId}, ${settings.disabled}, ${settings.keep}, ${sql.json(settings.replace)}, ${c.get('userId')})
        on conflict (workspace_id) do nothing returning version`
    : await sql`update template_rule_settings set disabled_details = ${settings.disabled}, keep_phrases = ${settings.keep},
        replace_rules = ${sql.json(settings.replace)}, updated_by = ${c.get('userId')}, version = version + 1
        where workspace_id = ${workspaceId} and version = ${version} returning version`;
  if (!saved) return c.json({ error: 'Someone else changed these rules while you had them open. They have been reloaded; make your change again.' }, 409);
  return c.json({ settings, version: saved.version });
});

templateRules.post('/preview', async (c) => {
  const parsed = Preview.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const sql = getDb(), workspaceId = c.get('workspaceId');
  let ticket = null;
  if (parsed.data.ticketId) {
    await checkTicketAccess(c, parsed.data.ticketId);
    ticket = (await previousReplyMaterial(workspaceId, parsed.data.ticketId, false))?.ticket;
    if (!ticket) return c.json({ error: 'Ticket not found.' }, 404);
  }
  const [[workspace], agents, settings] = await Promise.all([
    sql`select name from workspaces where id = ${workspaceId}`,
    sql`select u.name from workspace_members wm join users u on u.id = wm.user_id and u.deleted_at is null
      where wm.workspace_id = ${workspaceId} limit 500`,
    loadTemplateRuleSettings(workspaceId),
  ]);
  // {brand} is filled from the customer's own brand when a template is used,
  // so that is the name to look for; the workspace name stands in without one.
  const segments = detectDetails(parsed.data.text, { ticket: ticket?.display_id, customer: ticket, brand: ticket?.brand?.trim() || workspace?.name,
    agents: agents.map(a => a.name).filter(Boolean) }, settings);
  return c.json({ segments, text: replacedText(segments) });
});
