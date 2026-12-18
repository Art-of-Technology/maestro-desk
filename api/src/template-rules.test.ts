import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';

process.env.DATABASE_URL ||= 'postgresql://u:p@localhost:5432/test?sslmode=require';
process.env.BETTER_AUTH_SECRET ||= 'test-better-auth-secret-0123456789abcdef';
process.env.ANTHROPIC_API_KEY ||= 'anthropic-key-placeholder-0123456789';
process.env.POSTMARK_INBOUND_SECRET ||= 'inbound-secret-0123456789';

(process.env.RUN_DB_TESTS ? describe : describe.skip)('template rules (DB-backed)', () => {
  let sql: ReturnType<typeof import('./lib/db.js').getDb>;
  let app: typeof import('./index.js').default;
  let ws: string, other: string, adminToken: string, agentToken: string, ticketId: string, otherTicketId: string;
  let provider: any;
  const run = crypto.randomUUID();
  const api = (method: string, path: string, body?: unknown, token = adminToken, workspace = ws) => app.request(`/api/v1${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': workspace, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (res: Response) => await res.json() as any;

  beforeAll(async () => {
    sql = (await import('./lib/db.js')).getDb();
    app = (await import('./index.js')).default;
    const { auth } = await import('./lib/auth.js');
    const a = await auth.api.signUpEmail({ body: { email: `tplrules-admin-${run}@t.test`, password: 'password-12345', name: 'Jodi Smith' } });
    const b = await auth.api.signUpEmail({ body: { email: `tplrules-agent-${run}@t.test`, password: 'password-12345', name: 'Max Power' } });
    adminToken = a.token!; agentToken = b.token!;
    [ws, other] = await Promise.all([`tplrules-${run}`, `tplrules-other-${run}`].map(async s => (await sql`select provision_brand(${s}, ${s}) as id`)[0].id));
    await sql`update workspaces set name = 'Space Casino' where id = ${ws}`;
    const [adminRole] = await sql`select id from roles where workspace_id = ${ws} and is_admin = true limit 1`;
    const [agentRole] = await sql`select id from roles where workspace_id = ${ws} and is_admin = false limit 1`;
    const [otherRole] = await sql`select id from roles where workspace_id = ${other} and is_admin = true limit 1`;
    await sql`insert into workspace_members (workspace_id, user_id, role_id, active) values
      (${ws}, ${a.user.id}, ${adminRole.id}, true), (${ws}, ${b.user.id}, ${agentRole.id}, true), (${other}, ${a.user.id}, ${otherRole.id}, true)`;
    const ticket = async (workspace: string, first: string) => {
      const [customer] = await sql`insert into customers (workspace_id, display_id, first_name, last_name, email)
        values (${workspace}, ${'C-' + first}, ${first}, 'Lee', ${first.toLowerCase() + '@example.com'}) returning id`;
      const [row] = await sql`insert into tickets (workspace_id, display_id, customer_id, subject, status_key, priority_key)
        values (${workspace}, 'TK-900', ${customer.id}, 'Withdrawal', 'open', 'normal') returning id`;
      return row.id as string;
    };
    ticketId = await ticket(ws, 'Ann');
    otherTicketId = await ticket(other, 'Otto');
    const { anthropic } = await import('./lib/anthropic.js');
    provider = spyOn(anthropic.messages, 'create').mockImplementation((() => { throw new Error('provider must not be called'); }) as never);
  }, 30000);
  afterAll(async () => {
    provider?.mockRestore();
    if (ws && other) await sql`delete from workspaces where id in ${sql([ws, other])}`;
  });

  it('starts with the defaults and saves a brand\'s choices', async () => {
    expect((await json(await api('GET', '/template-rules'))).settings).toEqual({ disabled: [], keep: [], replace: [] });
    const saved = await api('PUT', '/template-rules', { version: 0, disabled: ['date', 'date'], keep: ['  Big  Bass Splash ', 'big bass splash', 'spacecasino.com/games'],
      replace: [{ phrase: 'Book of Dead', placeholder: 'game' }] });
    expect(saved.status).toBe(200);
    const expected = { disabled: ['date'], keep: ['Big Bass Splash', 'spacecasino.com/games'], replace: [{ phrase: 'Book of Dead', placeholder: 'game' }] };
    expect(await json(saved)).toEqual({ settings: expected, version: 1 });
    expect(await json(await api('GET', '/template-rules'))).toMatchObject({ settings: expected, version: 1 });
    // The other brand is untouched.
    expect((await json(await api('GET', '/template-rules', undefined, adminToken, other))).settings).toEqual({ disabled: [], keep: [], replace: [] });
  });

  it('refuses a save made from an older copy, so one admin cannot erase another\'s change', async () => {
    const stale = { disabled: [], keep: [], replace: [] };
    expect((await api('PUT', '/template-rules', { ...stale, version: 0 })).status).toBe(409);
    expect((await api('PUT', '/template-rules', { ...stale, version: 7 })).status).toBe(409);
    const current = await json(await api('GET', '/template-rules'));
    expect(current.settings.keep).toEqual(['Big Bass Splash', 'spacecasino.com/games']);
    const next = await api('PUT', '/template-rules', { ...current.settings, version: current.version });
    expect(await json(next)).toMatchObject({ version: 2 });
    expect((await api('PUT', '/template-rules', { ...current.settings, version: current.version })).status).toBe(409);
    expect((await api('PUT', '/template-rules', { ...stale })).status).toBe(400);
  });

  it('rejects settings it cannot use', async () => {
    for (const body of [
      { disabled: ['everything'], keep: [], replace: [] },
      { disabled: [], keep: ['ab'], replace: [] },
      { disabled: [], keep: [], replace: [{ phrase: 'Big Bass', placeholder: 'Game Name' }] },
      { disabled: [], keep: [], replace: [{ phrase: 'Big Bass', placeholder: 'name' }] },
      { disabled: [], keep: [], replace: [], extra: true },
      { disabled: [], keep: Array.from({ length: 201 }, (_, i) => `phrase ${i}`), replace: [] },
    ]) expect((await api('PUT', '/template-rules', { ...body, version: 2 })).status).toBe(400);
  });

  it('only a brand admin changes the rules; an agent without the template permission sees nothing', async () => {
    const [role] = await sql`select r.id, r.permissions from roles r join workspace_members wm on wm.role_id = r.id
      join users u on u.id = wm.user_id where wm.workspace_id = ${ws} and u.email = ${`tplrules-agent-${run}@t.test`}`;
    await sql`update roles set permissions = ${sql.json({ ...(role.permissions || {}), 'tools.templates': true, 'admin.inboxes': false, 'tickets.view_all': true })} where id = ${role.id}`;
    expect((await api('GET', '/template-rules', undefined, agentToken)).status).toBe(200);
    expect((await api('PUT', '/template-rules', { version: 2, disabled: [], keep: [], replace: [] }, agentToken)).status).toBe(403);
    await sql`update roles set permissions = ${sql.json({ ...(role.permissions || {}), 'tools.templates': false })} where id = ${role.id}`;
    expect((await api('GET', '/template-rules', undefined, agentToken)).status).toBe(403);
    expect((await api('POST', '/template-rules/preview', { text: 'Hi' }, agentToken)).status).toBe(403);
  });

  it('prepares a template from a reply with no AI call', async () => {
    const res = await api('POST', '/template-rules/preview', { ticketId,
      text: 'Hi Ann, your €50 from 12/03/2026 is on TK-900. Play Big Bass Splash at https://spacecasino.com/games/big-bass-splash or Book of Dead.\n\nJodi Smith\nSpace Casino' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.text).toBe('Hi {name}, your {amount} from 12/03/2026 is on {ticket}. Play Big Bass Splash at https://spacecasino.com/games/big-bass-splash or {game}.\n\n{agent}\n{brand}');
    expect(body.segments.filter((s: any) => s.original).map((s: any) => [s.original, s.placeholder, s.detail]))
      .toEqual([['Ann', '{name}', 'name'], ['€50', '{amount}', 'amount'], ['TK-900', '{ticket}', 'ticket'], ['Book of Dead', '{game}', 'custom'],
        ['Jodi Smith', '{agent}', 'agent'], ['Space Casino', '{brand}', 'brand']]);
    expect(provider).not.toHaveBeenCalled();
  });

  it('looks for the brand the customer belongs to, which is what {brand} is filled with', async () => {
    await sql`update customers set brand = 'Lucky Spins' where workspace_id = ${ws}`;
    const body = await json(await api('POST', '/template-rules/preview', { ticketId, text: 'Welcome to Lucky Spins, part of Space Casino.' }));
    expect(body.text).toBe('Welcome to {brand}, part of Space Casino.');
    await sql`update customers set brand = null where workspace_id = ${ws}`;
  });

  it('tries text without a ticket, using the saved rules', async () => {
    const body = await json(await api('POST', '/template-rules/preview', { text: 'Ann plays Book of Dead on 12/03/2026 for $5' }));
    expect(body.text).toBe('Ann plays {game} on 12/03/2026 for {amount}');
    expect((await api('POST', '/template-rules/preview', { text: 'x', settings: { disabled: [], keep: [], replace: [] } })).status).toBe(400);
  });

  it('never reads another brand\'s ticket', async () => {
    expect((await api('POST', '/template-rules/preview', { ticketId: otherTicketId, text: 'Hi Otto' })).status).toBe(404);
    expect((await api('POST', '/template-rules/preview', { ticketId: 'not-a-ticket', text: 'Hi' })).status).toBe(400);
    expect((await api('POST', '/template-rules/preview', { text: '' })).status).toBe(400);
  });
});
