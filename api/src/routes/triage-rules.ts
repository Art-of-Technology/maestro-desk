import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requirePermission } from '../lib/role-permissions.js';
import { getDb } from '../lib/db.js';
import { evaluateTriageRules, loadTriageContext, normaliseTriageText, MAX_TRIAGE_TAGS, MAX_TRIAGE_TEXT, type Sql } from '../lib/triage-rules-engine.js';

// Keyword triage rules: brand configuration, like assignment rules. Everything
// here needs admin.inboxes, and every query is scoped to the caller's brand.
export const triageRules = new Hono();

triageRules.use('*', requireAuth);
triageRules.use('*', async (c, next) => {
  const denied = await requirePermission(c, 'admin.inboxes');
  return denied ?? next();
});

const MAX_RULES = 100;
const COLUMNS = ['id', 'display_id', 'name', 'position', 'status', 'keywords', 'set_category_key', 'set_priority_key',
  'add_tags', 'match_count', 'last_match_at', 'created_at', 'updated_at'] as const;

const Keyword = z.string().trim().min(2).max(80);
const Fields = {
  name: z.string().trim().min(1).max(200),
  status: z.enum(['active', 'inactive']),
  keywords: z.array(Keyword).min(1).max(50),
  set_category_key: z.string().min(1).max(100).nullable(),
  set_priority_key: z.string().min(1).max(100).nullable(),
  add_tags: z.array(z.string().min(1).max(100)).max(MAX_TRIAGE_TAGS),
};
const CreateRule = z.object({ ...Fields, status: Fields.status.optional(), set_category_key: Fields.set_category_key.optional(),
  set_priority_key: Fields.set_priority_key.optional(), add_tags: Fields.add_tags.optional() }).strict();
const PatchRule = z.object(Fields).partial().strict();

// The same keyword typed twice, or in a different case, is one keyword.
function uniqueKeywords(keywords: string[]) {
  const seen = new Set<string>();
  return keywords.map(k => k.trim().replace(/\s+/g, ' ')).filter(k => {
    const key = normaliseTriageText(k);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type Outcome = { set_category_key: string | null; set_priority_key: string | null; add_tags: string[] };
// Only what the request changes is checked against the brand, so a rule whose
// category was later switched off can still be renamed or turned off.
// Runs inside the transaction that saves the rule. The tags are locked until
// it commits, so a tag cannot be renamed, merged or deleted in between: the
// tag change waits, then finds the saved rule and updates it.
async function outcomeError(sql: Sql, workspaceId: string, rule: Outcome, changed: readonly (keyof Outcome)[]) {
  if (!rule.set_category_key && !rule.set_priority_key && !rule.add_tags.length) return 'Choose a category, a priority or a tag for this rule to set.';
  if (rule.set_category_key && changed.includes('set_category_key')) {
    const [found] = await sql`select 1 from ticket_categories where workspace_id = ${workspaceId} and key = ${rule.set_category_key} and is_active`;
    if (!found) return 'That category does not exist, or is switched off, for this brand.';
  }
  if (rule.set_priority_key && changed.includes('set_priority_key')) {
    const [found] = await sql`select 1 from ticket_priorities where workspace_id = ${workspaceId} and key = ${rule.set_priority_key}`;
    if (!found) return 'That priority does not exist for this brand.';
  }
  if (rule.add_tags.length && changed.includes('add_tags')) {
    const found = await sql`select tag from tag_library where workspace_id = ${workspaceId} and tag in ${sql(rule.add_tags)} for share`;
    if (found.length !== new Set(rule.add_tags).size) return 'Choose existing tags. Admins can create tags in Settings.';
  }
  return null;
}

// Random, not a counter: with at most MAX_RULES per brand and 4 billion
// values, a clash inside one brand is not a practical concern.
const nextDisplayId = () => `TR-${crypto.randomUUID().slice(0, 8)}`;

triageRules.get('/', async (c) => {
  const sql = getDb();
  const rows = await sql`select ${sql(COLUMNS)} from triage_rules
    where workspace_id = ${c.get('workspaceId')} order by position, created_at, id`;
  return c.json({ triage_rules: rows });
});

triageRules.post('/', async (c) => {
  const sql = getDb(), workspaceId = c.get('workspaceId');
  const parsed = CreateRule.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const rule = { name: parsed.data.name, status: parsed.data.status ?? 'active', keywords: uniqueKeywords(parsed.data.keywords),
    set_category_key: parsed.data.set_category_key ?? null, set_priority_key: parsed.data.set_priority_key ?? null,
    add_tags: [...new Set(parsed.data.add_tags ?? [])] };
  if (!rule.keywords.length) return c.json({ error: 'Add at least one keyword.' }, 400);
  const result = await sql.begin(async tx => {
    // One brand's rules are created one at a time, so positions never clash.
    await tx`select pg_advisory_xact_lock(hashtextextended(${'triage-rules:' + workspaceId}, 0))`;
    const problem = await outcomeError(tx, workspaceId, rule, ['set_category_key', 'set_priority_key', 'add_tags']);
    if (problem) return { problem };
    const [{ n, last }] = await tx<{ n: number; last: number }[]>`
      select count(*)::int as n, coalesce(max(position), 0)::int as last from triage_rules where workspace_id = ${workspaceId}`;
    if (n >= MAX_RULES) return { problem: `A brand can have up to ${MAX_RULES} triage rules.` };
    const [created] = await tx`insert into triage_rules ${tx({ ...rule, workspace_id: workspaceId, display_id: nextDisplayId(), position: last + 1 })}
      returning ${tx(COLUMNS)}`;
    return { row: created };
  });
  if ('problem' in result) return c.json({ error: result.problem }, 400);
  return c.json({ triage_rule: result.row }, 201);
});

// A starting point for an iGaming brand. Created switched off, so nothing
// changes until an admin has read a rule and turned it on. A category or
// priority the brand does not have is left out rather than invented.
// Order matters: the first matching rule sets the category, so the sensitive,
// specific rules come before the broad payment ones ("deposit limit" is a
// responsible-gambling request, not a deposit problem).
const STARTER_RULES: { name: string; keywords: string[]; category?: string; priority?: string }[] = [
  { name: 'Responsible gambling', category: 'RG', priority: 'high', keywords: ['self-exclusion', 'self exclude', 'gambling problem', 'gambling addiction', 'deposit limit', 'cool off', 'time out', 'close my account'] },
  { name: 'Complaints', category: 'Complaints', priority: 'high', keywords: ['complaint', 'formal complaint', 'unacceptable', 'ombudsman', 'regulator', 'chargeback', 'legal action', 'lawyer'] },
  { name: 'Withdrawals', category: 'Payments', keywords: ['withdrawal', 'withdraw', 'cashout', 'cash out', 'payout', 'retiro', 'retirar'] },
  { name: 'Deposits and payments', category: 'Payments', keywords: ['deposit', 'payment failed', 'card declined', 'charged twice', 'transaction', 'depósito', 'pago'] },
  { name: 'Bonuses and promotions', category: 'Promotions', keywords: ['bonus', 'free spins', 'promo code', 'promotion', 'wagering', 'cashback', 'bono'] },
  { name: 'Verification (KYC)', category: 'DueDiligence', keywords: ['verification', 'verify my account', 'kyc', 'proof of address', 'proof of identity', 'source of funds', 'documents'] },
  { name: 'Account access', category: 'Account', keywords: ['login', 'log in', 'password', 'locked out', "can't access", 'reset password', 'two-factor'] },
];

triageRules.post('/starter', async (c) => {
  const sql = getDb(), workspaceId = c.get('workspaceId');
  const created = await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${'triage-rules:' + workspaceId}, 0))`;
    const existing = await tx<{ name: string; position: number }[]>`select name, position from triage_rules where workspace_id = ${workspaceId}`;
    const categories = new Set((await tx<{ key: string }[]>`select key from ticket_categories where workspace_id = ${workspaceId} and is_active`).map(r => r.key));
    const priorities = new Set((await tx<{ key: string }[]>`select key from ticket_priorities where workspace_id = ${workspaceId}`).map(r => r.key));
    const names = new Set(existing.map(r => r.name.toLowerCase()));
    let position = Math.max(0, ...existing.map(r => r.position));
    const rows = STARTER_RULES.filter(rule => !names.has(rule.name.toLowerCase())).map(rule => ({
      workspace_id: workspaceId, display_id: nextDisplayId(), name: rule.name, status: 'inactive', keywords: rule.keywords,
      set_category_key: rule.category && categories.has(rule.category) ? rule.category : null,
      set_priority_key: rule.priority && priorities.has(rule.priority) ? rule.priority : null,
    })).filter(rule => rule.set_category_key || rule.set_priority_key).slice(0, Math.max(0, MAX_RULES - existing.length))
      .map(rule => ({ ...rule, position: ++position }));
    return rows.length ? tx`insert into triage_rules ${tx(rows)} returning ${tx(COLUMNS)}` : [];
  });
  return c.json({ triage_rules: created }, 201);
});

const Uuid = z.string().uuid();

// Test some text against the rules without creating a ticket. Inactive rules
// are included (and marked) so an admin can try a rule before switching it on.
triageRules.post('/test', async (c) => {
  const parsed = z.object({ subject: z.string().max(1000).default(''), body: z.string().max(MAX_TRIAGE_TEXT).default('') }).strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const sql = getDb(), workspaceId = c.get('workspaceId');
  const context = await loadTriageContext(sql, workspaceId, true);
  const start = { categoryKey: null, priorityKey: 'normal' };
  const active = context.rules.filter(rule => rule.status === 'active');
  const outcome = evaluateTriageRules(active, parsed.data, start, context.priorityRank, context.knownTags);
  const all = evaluateTriageRules(context.rules, parsed.data, start, context.priorityRank, context.knownTags);
  return c.json({
    category_key: outcome.categoryKey, priority_key: outcome.priorityKey !== start.priorityKey ? outcome.priorityKey : null, tags: outcome.tags,
    matched: context.rules.filter(rule => all.ruleIds.includes(rule.id))
      .map(rule => ({ id: rule.id, display_id: rule.display_id, name: rule.name, status: rule.status })),
  });
});

triageRules.post('/reorder', async (c) => {
  const parsed = z.object({ ids: z.array(Uuid).min(1).max(MAX_RULES) }).strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || new Set(parsed.data.ids).size !== parsed.data.ids.length) return c.json({ error: 'Invalid body' }, 400);
  const sql = getDb(), workspaceId = c.get('workspaceId'), ids = parsed.data.ids;
  const ok = await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${'triage-rules:' + workspaceId}, 0))`;
    const existing = await tx<{ id: string }[]>`select id from triage_rules where workspace_id = ${workspaceId}`;
    // The list must be this brand's complete set, so no rule is left with a stale position.
    if (existing.length !== ids.length || existing.some(row => !ids.includes(row.id))) return false;
    await tx`update triage_rules r set position = o.position::int
      from unnest(${ids}::uuid[]) with ordinality as o(id, position)
      where r.id = o.id and r.workspace_id = ${workspaceId}`;
    return true;
  });
  if (!ok) return c.json({ error: 'The rule list has changed. Refresh and try again.' }, 409);
  return c.json({ ok: true });
});

triageRules.patch('/:id', async (c) => {
  const sql = getDb(), workspaceId = c.get('workspaceId'), id = c.req.param('id');
  if (!Uuid.safeParse(id).success) return c.json({ error: 'Triage rule not found' }, 404);
  const parsed = PatchRule.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400);
  const changes: Record<string, unknown> = { ...parsed.data };
  if (!Object.keys(changes).length) return c.json({ error: 'No fields to update' }, 400);
  if (parsed.data.keywords) {
    changes.keywords = uniqueKeywords(parsed.data.keywords);
    if (!(changes.keywords as string[]).length) return c.json({ error: 'Add at least one keyword.' }, 400);
  }
  if (parsed.data.add_tags) changes.add_tags = [...new Set(parsed.data.add_tags)];
  const result = await sql.begin(async tx => {
    const [current] = await tx<Outcome[]>`select set_category_key, set_priority_key, add_tags from triage_rules
      where id = ${id} and workspace_id = ${workspaceId} for update`;
    if (!current) return { status: 404 as const, error: 'Triage rule not found' };
    // The editor sends every field, so "changed" means the value differs.
    const changed = (['set_category_key', 'set_priority_key', 'add_tags'] as const)
      .filter(key => key in changes && JSON.stringify(changes[key]) !== JSON.stringify(current[key]));
    const problem = await outcomeError(tx, workspaceId, { ...current, ...changes } as Outcome, changed);
    if (problem) return { status: 400 as const, error: problem };
    const [row] = await tx`update triage_rules set ${tx(changes)} where id = ${id} and workspace_id = ${workspaceId} returning ${tx(COLUMNS)}`;
    return { row };
  });
  if ('error' in result) return c.json({ error: result.error }, result.status);
  return c.json({ triage_rule: result.row });
});

triageRules.delete('/:id', async (c) => {
  const id = c.req.param('id');
  if (Uuid.safeParse(id).success) await getDb()`delete from triage_rules where id = ${id} and workspace_id = ${c.get('workspaceId')}`;
  return new Response(null, { status: 204 });
});
