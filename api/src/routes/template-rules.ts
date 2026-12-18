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

export async function loadTemplateRuleSettings(workspaceId: string): Promise<TemplateRuleSettings> {
  const sql = getDb();
  const [row] = await sql`select disabled_details, keep_phrases, replace_rules from template_rule_settings where workspace_id = ${workspaceId}`;
  // Stored values were validated when saved; read them defensively all the same.
  const replace = Array.isArray(row?.replace_rules) ? row.replace_rules.filter((r: any) =>
    typeof r?.phrase === 'string' && typeof r?.placeholder === 'string' && /^[a-z][a-z0-9_]{0,29}$/.test(r.placeholder)) : [];
  return { disabled: row?.disabled_details || [], keep: row?.keep_phrases || [], replace };
}

templateRules.get('/', async (c) => c.json({ settings: await loadTemplateRuleSettings(c.get('workspaceId')), details: DETAILS }));

templateRules.put('/', async (c) => {
  const denied = await requirePermission(c, 'admin.inboxes');
  if (denied) return denied;
  const parsed = Settings.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const settings = normalise(parsed.data);
  const reserved = settings.replace.find(r => RESERVED.has(r.placeholder));
  if (reserved) return c.json({ error: `{${reserved.placeholder}} is a built-in placeholder. Choose another name, such as {game}.` }, 400);
  const sql = getDb(), workspaceId = c.get('workspaceId');
  await sql`insert into template_rule_settings (workspace_id, disabled_details, keep_phrases, replace_rules, updated_by)
    values (${workspaceId}, ${settings.disabled}, ${settings.keep}, ${sql.json(settings.replace)}, ${c.get('userId')})
    on conflict (workspace_id) do update set disabled_details = excluded.disabled_details, keep_phrases = excluded.keep_phrases,
      replace_rules = excluded.replace_rules, updated_by = excluded.updated_by`;
  return c.json({ settings });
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
  const segments = detectDetails(parsed.data.text, { ticket: ticket?.display_id, customer: ticket, brand: workspace?.name,
    agents: agents.map(a => a.name).filter(Boolean) }, settings);
  return c.json({ segments, text: replacedText(segments) });
});
