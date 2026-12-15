import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { evaluateTriageRules, keywordMatches, normaliseTriageText, type TriageRule } from './lib/triage-rules-engine.js';

process.env.DATABASE_URL ||= 'postgresql://u:p@localhost:5432/test?sslmode=require';
process.env.BETTER_AUTH_SECRET ||= 'test-better-auth-secret-0123456789abcdef';
process.env.ANTHROPIC_API_KEY ||= 'anthropic-key-placeholder-0123456789';
process.env.POSTMARK_INBOUND_SECRET ||= 'inbound-secret-0123456789';

describe('keyword matching', () => {
  const text = (value: string) => normaliseTriageText(value);
  it('matches whole words and phrases, ignoring case, accents and spacing', () => {
    expect(keywordMatches(text('My WITHDRAWAL is late'), 'withdrawal')).toBe(true);
    expect(keywordMatches(text('I want to   cash\nout today'), 'Cash Out')).toBe(true);
    expect(keywordMatches(text('Hice un deposito ayer'), 'depósito')).toBe(true);
    expect(keywordMatches(text('I can’t access my account'), "can't access")).toBe(true);
    expect(keywordMatches(text('self-exclusion please'), 'self-exclusion')).toBe(true);
  });
  it('does not match inside a longer word', () => {
    expect(keywordMatches(text('this is a better offer'), 'bet')).toBe(false);
    expect(keywordMatches(text('prepayment'), 'payment')).toBe(false);
    expect(keywordMatches(text('bet365 login'), 'bet')).toBe(false);
    expect(keywordMatches(text('bet, please'), 'bet')).toBe(true);
  });
  it('matches scripts written without spaces, and other alphabets', () => {
    expect(keywordMatches(text('出金が三日間保留中です'), '出金')).toBe(true);
    expect(keywordMatches(text('Где мой вывод средств?'), 'вывод')).toBe(true);
    expect(keywordMatches(text('выводить'), 'вывод')).toBe(false);
  });
  it('never reads half a word where a very long message is cut', () => {
    const cut = 'x '.repeat(9998) + ' better';
    expect(cut.length).toBeGreaterThan(20000);
    expect(keywordMatches(text(cut), 'bet')).toBe(false);
    expect(keywordMatches(text('withdrawal ' + 'x '.repeat(9000)), 'withdrawal')).toBe(true);
    // A word that ends exactly at the limit is kept.
    expect(keywordMatches(text('x '.repeat(9998) + ' bet and more'), 'bet')).toBe(true);
    // Long text with no spaces (Chinese, or one endless token) is still read.
    expect(keywordMatches(text('提款' + '字'.repeat(20500)), '提款')).toBe(true);
    expect(keywordMatches(text('withdrawal ' + 'x'.repeat(20500)), 'withdrawal')).toBe(true);
  });
  it('an empty keyword never matches', () => {
    expect(keywordMatches(text('anything'), '   ')).toBe(false);
  });
});

describe('rule evaluation', () => {
  const rank = new Map([['low', 10], ['normal', 20], ['high', 30], ['urgent', 40]]);
  const tags = new Set(['vip', 'payments', 'rg', 'legal']);
  const rule = (id: string, keywords: string[], set: Partial<TriageRule> = {}): TriageRule =>
    ({ id, keywords, set_category_key: null, set_priority_key: null, add_tags: [], ...set });
  const run = (rules: TriageRule[], body: string, current = { categoryKey: null as string | null, priorityKey: 'normal' }) =>
    evaluateTriageRules(rules, { subject: '', body }, current, rank, tags);

  it('the first matching rule sets the category, and only when the ticket has none', () => {
    const rules = [rule('a', ['withdrawal'], { set_category_key: 'Payments' }), rule('b', ['complaint'], { set_category_key: 'Complaints' })];
    expect(run(rules, 'complaint about my withdrawal')).toMatchObject({ categoryKey: 'Payments', ruleIds: ['a', 'b'] });
    expect(run(rules, 'complaint only').categoryKey).toBe('Complaints');
    expect(run(rules, 'withdrawal', { categoryKey: 'Account', priorityKey: 'normal' }).categoryKey).toBe('Account');
    expect(run(rules, 'nothing relevant')).toEqual({ categoryKey: null, priorityKey: 'normal', tags: [], ruleIds: [] });
  });
  it('raises priority to the highest matching rule and never lowers it', () => {
    const rules = [rule('a', ['late'], { set_priority_key: 'high' }), rule('b', ['lawyer'], { set_priority_key: 'urgent' }),
      rule('c', ['thanks'], { set_priority_key: 'low' }), rule('d', ['odd'], { set_priority_key: 'not-a-priority' })];
    expect(run(rules, 'late and my lawyer says thanks').priorityKey).toBe('urgent');
    expect(run(rules, 'thanks').priorityKey).toBe('normal');
    expect(run(rules, 'late', { categoryKey: null, priorityKey: 'urgent' }).priorityKey).toBe('urgent');
    expect(run(rules, 'odd').priorityKey).toBe('normal');
  });
  it('adds at most three tags, only ones the brand has', () => {
    const rules = [rule('a', ['one'], { add_tags: ['vip', 'unknown', 'payments'] }), rule('b', ['one'], { add_tags: ['payments', 'rg', 'legal'] })];
    expect(run(rules, 'one').tags).toEqual(['vip', 'payments', 'rg']);
  });
  it('a phrase does not match across the subject and the message', () => {
    const rules = [rule('a', ['cash out'], { set_category_key: 'Payments' })];
    const at = (subject: string, body: string) => evaluateTriageRules(rules, { subject, body }, { categoryKey: null, priorityKey: 'normal' }, rank, tags).categoryKey;
    expect(at('Cash', 'Out of curiosity, when will support reply?')).toBeNull();
    expect(at('How do I cash out', '')).toBe('Payments');
    expect(at('', 'I want to cash\nout')).toBe('Payments');
  });
  it('uses the subject as well as the message', () => {
    expect(evaluateTriageRules([rule('a', ['bonus'], { set_category_key: 'Promotions' })], { subject: 'Bonus missing', body: 'hello' },
      { categoryKey: null, priorityKey: 'normal' }, rank, tags).categoryKey).toBe('Promotions');
  });
});

(process.env.RUN_DB_TESTS ? describe : describe.skip)('triage rules (DB-backed)', () => {
  let sql: ReturnType<typeof import('./lib/db.js').getDb>;
  let app: typeof import('./index.js').default;
  let inbound: typeof import('./lib/inbound-email.js').processInboundEmail;
  let ws: string, other: string, admin: string, agent: string, adminToken: string, agentToken: string, customerId: string;
  let provider: any;
  const run = crypto.randomUUID();
  const slug = `triage-${run}`;
  const clientIp = `2001:db8:${run.replace(/-/g, '').slice(0, 24).match(/.{4}/g)!.join(':')}`;
  const realFetch = globalThis.fetch;
  const api = (method: string, path: string, body?: unknown, token = adminToken, workspace = ws) => app.request(`/api/v1${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': workspace, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const createRule = async (body: Record<string, unknown>) => {
    const res = await api('POST', '/triage-rules', body);
    expect(res.status).toBe(201);
    return (await res.json() as any).triage_rule;
  };
  const email = (subject: string, body: string, from = `customer-${run}@cust.test`) => {
    const id = crypto.randomUUID();
    return { MessageID: id, From: from, FromFull: { Email: from, Name: 'Customer' }, ToFull: [{ Email: `support@${slug}.test` }],
      Subject: subject, TextBody: body, HtmlBody: '', Headers: [{ Name: 'Message-Id', Value: `<${id}@cust.test>` }] } as any;
  };
  const ticket = async (id: string) => {
    const [row] = await sql`select priority_key, category_key from tickets where id = ${id} and workspace_id = ${ws}`;
    const tags = await sql`select tag from ticket_tags where ticket_id = ${id} and workspace_id = ${ws} order by tag`;
    return { priority: row.priority_key, category: row.category_key, tags: tags.map(t => t.tag) };
  };

  beforeAll(async () => {
    sql = (await import('./lib/db.js')).getDb();
    app = (await import('./index.js')).default;
    inbound = (await import('./lib/inbound-email.js')).processInboundEmail;
    const { auth } = await import('./lib/auth.js');
    const a = await auth.api.signUpEmail({ body: { email: `triage-admin-${run}@t.test`, password: 'password-12345', name: 'Admin' } });
    admin = a.user.id; adminToken = a.token!;
    const b = await auth.api.signUpEmail({ body: { email: `triage-agent-${run}@t.test`, password: 'password-12345', name: 'Agent' } });
    agent = b.user.id; agentToken = b.token!;
    [ws, other] = await Promise.all([slug, `triage-other-${run}`].map(async s => (await sql`select provision_brand(${s}, ${s}) as id`)[0].id));
    const [adminRole] = await sql`select id from roles where workspace_id = ${ws} and is_admin = true limit 1`;
    const [agentRole] = await sql`select id from roles where workspace_id = ${ws} and is_admin = false limit 1`;
    const [otherRole] = await sql`select id from roles where workspace_id = ${other} and is_admin = true limit 1`;
    await sql`insert into workspace_members (workspace_id, user_id, role_id, active) values
      (${ws}, ${admin}, ${adminRole.id}, true), (${ws}, ${agent}, ${agentRole.id}, true), (${other}, ${admin}, ${otherRole.id}, true)`;
    await sql`insert into tag_library (workspace_id, tag, kind) values (${ws}, 'payments', 'manual'), (${ws}, 'legal', 'manual'), (${other}, 'other-only', 'manual')`;
    await sql`insert into channels (workspace_id, display_id, name, type, address, default_priority_key, default_category_key)
      values (${ws}, 'TRIAGE-CHANNEL', 'Support', 'email', ${`support@${slug}.test`}, 'high', null)`;
    const [customer] = await sql`insert into customers (workspace_id, display_id, first_name, last_name) values (${ws}, 'C-TRIAGE', 'Ann', 'Lee') returning id`;
    customerId = customer.id;
    const { anthropic } = await import('./lib/anthropic.js');
    provider = spyOn(anthropic.messages, 'create').mockImplementation((() => { throw new Error('provider must not be called'); }) as never);
  }, 30000);
  beforeEach(async () => {
    globalThis.fetch = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    await sql`delete from triage_rules where workspace_id in (${ws}, ${other})`;
    await sql`update ticket_categories set is_active = true where workspace_id = ${ws}`;
  });
  afterEach(() => { globalThis.fetch = realFetch; });
  afterAll(async () => {
    provider?.mockRestore();
    if (ws && other) await sql`delete from workspaces where id in (${ws}, ${other})`;
    if (admin && agent) await sql`delete from users where id in (${admin}, ${agent})`;
    await sql`delete from rate_limit_hits where bucket = ${'portal-ticket:' + clientIp}`;
  });

  it('only brand admins can read or change rules, and only their own brand\'s', async () => {
    for (const [method, path, body] of [['GET', '/triage-rules'], ['POST', '/triage-rules', { name: 'x', keywords: ['aa'], set_priority_key: 'high' }],
      ['POST', '/triage-rules/test', { subject: 'a', body: 'b' }], ['POST', '/triage-rules/starter', {}]] as const) {
      expect((await api(method, path, body, agentToken)).status).toBe(403);
    }
    const rule = await createRule({ name: 'Withdrawals', keywords: ['withdrawal'], set_category_key: 'Payments' });
    expect(((await (await api('GET', '/triage-rules', undefined, adminToken, other)).json()) as any).triage_rules).toEqual([]);
    expect((await api('PATCH', `/triage-rules/${rule.id}`, { name: 'Stolen' }, adminToken, other)).status).toBe(404);
    expect((await api('DELETE', `/triage-rules/${rule.id}`, undefined, adminToken, other)).status).toBe(204);
    expect((await api('POST', '/triage-rules/reorder', { ids: [rule.id] }, adminToken, other)).status).toBe(409);
    const [kept] = await sql`select name from triage_rules where id = ${rule.id}`;
    expect(kept.name).toBe('Withdrawals');
  });

  it('validates rules against the brand\'s categories, priorities and tags', async () => {
    const bad = async (body: Record<string, unknown>) => (await api('POST', '/triage-rules', { name: 'Rule', keywords: ['word'], ...body })).status;
    expect(await bad({})).toBe(400);
    expect(await bad({ set_category_key: 'NoSuchCategory' })).toBe(400);
    expect(await bad({ set_priority_key: 'critical' })).toBe(400);
    expect(await bad({ add_tags: ['other-only'] })).toBe(400);
    expect(await bad({ add_tags: ['payments'], keywords: [] })).toBe(400);
    expect(await bad({ add_tags: ['payments'], keywords: ['a'] })).toBe(400);
    expect(await bad({ add_tags: ['payments'], workspace_id: other })).toBe(400);
    const rule = await createRule({ name: ' Payments ', keywords: ['Withdrawal', 'withdrawal ', 'cash  out'], add_tags: ['payments', 'payments'] });
    expect(rule).toMatchObject({ name: 'Payments', keywords: ['Withdrawal', 'cash out'], add_tags: ['payments'], status: 'active', position: 1 });
    expect(rule.display_id).toMatch(/^TR-[0-9a-f]{8}$/);
    // A rule must keep doing something, and a category switched off later can't be chosen.
    expect((await api('PATCH', `/triage-rules/${rule.id}`, { add_tags: [] })).status).toBe(400);
    await sql`update ticket_categories set is_active = false where workspace_id = ${ws} and key = 'Fraud'`;
    expect((await api('PATCH', `/triage-rules/${rule.id}`, { set_category_key: 'Fraud' })).status).toBe(400);
    expect((await api('PATCH', `/triage-rules/${rule.id}`, { status: 'inactive', set_priority_key: 'urgent' })).status).toBe(200);
    expect((await api('PATCH', `/triage-rules/not-a-uuid`, { status: 'inactive' })).status).toBe(404);
  });

  it('a tag deleted while a rule is being saved cannot end up on the rule', async () => {
    await sql`insert into tag_library (workspace_id, tag, kind) values (${ws}, 'race-a', 'manual'), (${ws}, 'race-b', 'manual') on conflict do nothing`;
    // The delete is in flight: saving a rule with that tag waits, then is refused.
    let saving: Promise<Response> | undefined;
    await sql.begin(async tx => {
      await tx`delete from tag_library where workspace_id = ${ws} and tag = 'race-a'`;
      saving = Promise.resolve(api('POST', '/triage-rules', { name: 'Race A', keywords: ['raceword'], add_tags: ['race-a'] }));
      await new Promise(resolve => setTimeout(resolve, 300));
    });
    expect((await saving!).status).toBe(400);
    // The rule is saved first: the tag delete that follows removes it from the rule.
    const saved = await createRule({ name: 'Race B', keywords: ['raceword'], set_priority_key: 'high', add_tags: ['race-b'] });
    expect((await api('DELETE', '/tags/race-b')).status).toBe(204);
    expect((await sql`select add_tags from triage_rules where id = ${saved.id}`)[0].add_tags).toEqual([]);
    await sql`delete from triage_rules where id = ${saved.id}`;
  });

  it('a rule can still be edited after its category is switched off, and survives its category or tag going away', async () => {
    await sql`insert into ticket_categories (workspace_id, key, label) values (${ws}, 'TriageTemp', 'Temp') on conflict do nothing`;
    await sql`insert into tag_library (workspace_id, tag, kind) values (${ws}, 'temp-a', 'manual'), (${ws}, 'temp-b', 'manual') on conflict do nothing`;
    const rule = await createRule({ name: 'Temp', keywords: ['tempword'], set_category_key: 'TriageTemp', add_tags: ['temp-a', 'payments'] });
    const only = await createRule({ name: 'Category only', keywords: ['tempword'], set_category_key: 'TriageTemp' });
    // The editor sends every field; unchanged values are not re-validated.
    await sql`update ticket_categories set is_active = false where workspace_id = ${ws} and key = 'TriageTemp'`;
    const full = { name: 'Temp renamed', keywords: ['tempword'], set_category_key: 'TriageTemp', set_priority_key: null, add_tags: ['temp-a', 'payments'] };
    expect((await api('PATCH', `/triage-rules/${rule.id}`, full)).status).toBe(200);
    // Tag renamed, merged, then deleted: the rule follows each time.
    const tagApi = (method: string, path: string, body?: unknown) => api(method, `/tags/${path}`, body);
    expect((await tagApi('POST', 'temp-a/merge', { into: 'temp-b' })).status).toBeLessThan(300);
    expect((await sql`select add_tags from triage_rules where id = ${rule.id}`)[0].add_tags).toEqual(['temp-b', 'payments']);
    expect((await tagApi('DELETE', 'temp-b')).status).toBe(204);
    expect((await sql`select add_tags from triage_rules where id = ${rule.id}`)[0].add_tags).toEqual(['payments']);
    // Deleting the category clears it from both rules without failing.
    await sql`delete from ticket_categories where workspace_id = ${ws} and key = 'TriageTemp'`;
    const rows = await sql`select name, set_category_key from triage_rules where id in (${rule.id}, ${only.id}) order by name`;
    expect(rows.map(r => [r.name, r.set_category_key])).toEqual([['Category only', null], ['Temp renamed', null]]);
    // A rule left with nothing to set does nothing, and never blocks a ticket.
    const created = await inbound({ workspaceId: ws, payload: email('tempword', 'tempword again') });
    expect(await ticket(created.ticket_id)).toEqual({ priority: 'high', category: null, tags: ['payments'] });
    // Deleting a whole brand with such a rule works.
    const [scratch] = await sql`select provision_brand(${'triage-scratch-' + run}, ${'triage-scratch-' + run}) as id`;
    await sql`insert into triage_rules (workspace_id, display_id, name, position, keywords, set_category_key)
      values (${scratch.id}, 'TR-scratch', 'Category only', 1, ${['word']}, 'Payments')`;
    await sql`delete from workspaces where id = ${scratch.id}`;
    expect(await sql`select 1 from triage_rules where workspace_id = ${scratch.id}`).toHaveLength(0);
  });

  it('reorders the complete list only', async () => {
    const a = await createRule({ name: 'A', keywords: ['alpha'], set_priority_key: 'high' });
    const b = await createRule({ name: 'B', keywords: ['beta'], set_priority_key: 'high' });
    expect((await api('POST', '/triage-rules/reorder', { ids: [b.id] })).status).toBe(409);
    expect((await api('POST', '/triage-rules/reorder', { ids: [b.id, b.id] })).status).toBe(400);
    expect((await api('POST', '/triage-rules/reorder', { ids: [b.id, a.id] })).status).toBe(200);
    const list = ((await (await api('GET', '/triage-rules')).json()) as any).triage_rules;
    expect(list.map((r: any) => r.name)).toEqual(['B', 'A']);
  });

  it('adds starter rules switched off, once, using only categories the brand has', async () => {
    await sql`update ticket_categories set is_active = false where workspace_id = ${ws} and key = 'Promotions'`;
    const first = ((await (await api('POST', '/triage-rules/starter', {})).json()) as any).triage_rules;
    expect(first.length).toBe(6);
    expect(first.every((r: any) => r.status === 'inactive')).toBe(true);
    expect(first.map((r: any) => r.name)).not.toContain('Bonuses and promotions');
    expect(first.find((r: any) => r.name === 'Complaints')).toMatchObject({ set_category_key: 'Complaints', set_priority_key: 'high' });
    // Switched on together, a deposit-limit request is responsible gambling, not payments.
    await sql`update triage_rules set status = 'active' where workspace_id = ${ws}`;
    const limit: any = await (await api('POST', '/triage-rules/test', { subject: 'Please set a deposit limit', body: '' })).json();
    expect(limit).toMatchObject({ category_key: 'RG', priority_key: 'high' });
    await sql`update triage_rules set status = 'inactive' where workspace_id = ${ws}`;
    expect(((await (await api('POST', '/triage-rules/starter', {})).json()) as any).triage_rules).toEqual([]);
    // Switched off: a new ticket is not touched.
    const created = await inbound({ workspaceId: ws, payload: email('Formal complaint', 'I want to make a complaint') });
    expect(await ticket(created.ticket_id)).toEqual({ priority: 'high', category: null, tags: [] });
  });

  it('test endpoint shows what would happen, marking rules that are switched off', async () => {
    await createRule({ name: 'Withdrawals', keywords: ['withdrawal'], set_category_key: 'Payments', add_tags: ['payments'] });
    await createRule({ name: 'Legal', keywords: ['lawyer'], set_priority_key: 'urgent', status: 'inactive' });
    const result: any = await (await api('POST', '/triage-rules/test', { subject: 'Withdrawal', body: 'My lawyer will call' })).json();
    expect(result).toMatchObject({ category_key: 'Payments', priority_key: null, tags: ['payments'] });
    expect(result.matched.map((m: any) => [m.name, m.status])).toEqual([['Withdrawals', 'active'], ['Legal', 'inactive']]);
    expect(await sql`select 1 from triage_rules where workspace_id = ${ws} and match_count > 0`).toHaveLength(0);
  });

  it('applies rules to new email, portal and agent tickets with no AI call', async () => {
    await createRule({ name: 'Withdrawals', keywords: ['withdrawal', 'retiro'], set_category_key: 'Payments', add_tags: ['payments'] });
    await createRule({ name: 'Legal', keywords: ['lawyer'], set_priority_key: 'urgent', add_tags: ['legal'] });
    await createRule({ name: 'Calm', keywords: ['withdrawal'], set_priority_key: 'low', set_category_key: 'Account' });
    // Another brand's rule must never apply here.
    await sql`insert into triage_rules (workspace_id, display_id, name, position, keywords, set_priority_key)
      values (${other}, 'TR-OTHER', 'Other brand', 1, ${['withdrawal']}, 'urgent')`;
    await sql`update workspaces set ai_credits_micro = 0 where id = ${ws}`;

    // Email: channel default priority is high; "low" must not lower it.
    const mail = await inbound({ workspaceId: ws, payload: email('Where is my withdrawal', 'It has been three days.') });
    expect(await ticket(mail.ticket_id)).toEqual({ priority: 'high', category: 'Payments', tags: ['payments'] });

    // Portal: starts at normal with no category.
    const portal = await app.request(`/api/v1/public/${slug}/tickets`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': clientIp },
      body: JSON.stringify({ name: 'Customer', email: `portal-${run}@cust.test`, subject: 'Mi retiro', body: 'My lawyer is asking about it.' }) });
    expect(portal.status).toBe(201);
    expect(await ticket((await portal.json() as any).ticket.id)).toEqual({ priority: 'urgent', category: 'Payments', tags: ['legal', 'payments'] });

    // Agent: a chosen category is kept; a chosen priority is only raised.
    const made = await api('POST', '/tickets', { subject: 'Withdrawal query', customer_id: customerId, priority_key: 'low',
      category_key: 'Complaints', initial_message: 'Customer mentions a lawyer' });
    expect(made.status).toBe(201);
    const madeBody: any = await made.json();
    expect(await ticket(madeBody.ticket?.id ?? madeBody.id)).toEqual({ priority: 'urgent', category: 'Complaints', tags: ['legal', 'payments'] });

    // Inbox message converted to a ticket by an agent.
    const [message] = await sql`insert into inbox_messages (workspace_id, channel_id, received_at, from_email, from_name, subject, body)
      select ${ws}, id, now(), ${`customer-${run}@cust.test`}, 'Customer', 'Withdrawal again', 'Still waiting'
      from channels where workspace_id = ${ws} and display_id = 'TRIAGE-CHANNEL' returning id`;
    const converted = await api('POST', `/inbox/${message.id}/convert`, {});
    expect(converted.status).toBe(201);
    expect(await ticket((await converted.json() as any).ticket.id)).toEqual({ priority: 'normal', category: 'Payments', tags: ['payments'] });

    const counts = await sql`select name, match_count from triage_rules where workspace_id = ${ws} order by position`;
    expect(counts.map(r => [r.name, r.match_count])).toEqual([['Withdrawals', 4], ['Legal', 2], ['Calm', 3]]);
    const [foreign] = await sql`select match_count from triage_rules where workspace_id = ${other}`;
    expect(foreign.match_count).toBe(0);
    expect(provider.mock.calls.filter((call: any[]) => JSON.stringify(call[0]).includes('triage_rule'))).toHaveLength(0);
  });

  it('leaves spam alone and never blocks a ticket when rules cannot be read', async () => {
    await createRule({ name: 'Withdrawals', keywords: ['withdrawal'], set_category_key: 'Payments', set_priority_key: 'urgent', add_tags: ['payments'] });
    const from = `spammer-${run}@cust.test`;
    const first = await inbound({ workspaceId: ws, payload: email('hello there', 'first contact', from) });
    await sql`update customers set is_spam = true where id = ${first.customer_id}`;
    const spam = await inbound({ workspaceId: ws, payload: email('withdrawal', 'withdrawal withdrawal', from) });
    expect(await ticket(spam.ticket_id)).toEqual({ priority: 'high', category: null, tags: [] });
    const [rule] = await sql`select match_count from triage_rules where workspace_id = ${ws}`;
    expect(rule.match_count).toBe(0);

    const engine = await import('./lib/triage-rules-engine.js');
    const broken = Object.assign(((..._args: unknown[]) => { throw new Error('database unavailable'); }) as never, {});
    expect(await engine.triageNewTicket(broken, ws, { subject: 'withdrawal', body: '', categoryKey: null, priorityKey: 'normal' }))
      .toEqual({ categoryKey: null, priorityKey: 'normal', tags: [], ruleIds: [] });
  });
});
