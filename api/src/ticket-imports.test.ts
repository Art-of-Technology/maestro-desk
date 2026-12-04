import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

const run = process.env.RUN_DB_TESTS ? describe : describe.skip;
run('ticket CSV imports', () => {
  let app: typeof import('./index.js').default, sql: ReturnType<typeof import('./lib/db.js').getDb>;
  let ws: string, other: string, user: string, token: string, inbox: string, foreign: string, adminRole: string;
  const suffix = randomUUID();
  const realFetch = globalThis.fetch;
  let outboundCalls = 0;
  const row = (subject: string, extra = {}) => ({ email: 'customer@example.test', subject, ...extra });
  const request = (action: string, rows: unknown[], channel = inbox, workspace = ws) => app.request('/api/v1/ticket-imports/' + action, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': workspace, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel_id: channel, rows }),
  });
  const count = async () => Number((await sql`select count(*) as n from tickets where workspace_id=${ws}`)[0].n);
  beforeAll(async () => {
    app = (await import('./index.js')).default; sql = (await import('./lib/db.js')).getDb();
    const { auth } = await import('./lib/auth.js');
    const signed: any = await auth.api.signUpEmail({ body: { email: `import-${suffix}@t.test`, password: 'password-12345', name: 'Import Agent' } });
    user = signed.user.id; token = signed.token;
    [ws, other] = await Promise.all(['a','b'].map(async part => {
      const [w] = await sql`select provision_brand(${'Import ' + part}, ${'import-' + part + '-' + suffix}) as id`;
      const [role] = await sql`select id from roles where workspace_id=${w.id} and is_admin limit 1`;
      await sql`insert into workspace_members(workspace_id,user_id,role_id) values (${w.id},${user},${role.id})`;
      if (part === 'a') adminRole = role.id;
      return w.id;
    }));
    const createInbox = async (workspace: string, part: string) => {
      const domain = `${part}-${suffix}.test`;
      await sql`insert into workspace_email_domains(workspace_id,domain,verified_at) values (${workspace},${domain},now())`;
      const [channel] = await sql`insert into channels(workspace_id,display_id,name,type,address,status)
        values (${workspace},'CH-IMPORT','Support','email',${'support@' + domain},'active') returning id`;
      return channel.id;
    };
    inbox = await createInbox(ws, 'a'); foreign = await createInbox(other, 'b');
    await sql`insert into tag_library(workspace_id,tag,kind) values (${ws},'cipiti','manual') on conflict do nothing`;
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('postmarkapp.com')) outboundCalls++;
      return Response.json({ ok: true });
    }) as typeof fetch;
  }, 30000);
  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (!sql) return;
    for (const id of [ws,other].filter(Boolean)) await sql`delete from workspaces where id=${id}`;
    if (user) await sql`delete from users where id=${user}`;
  });
  it('previews without writes, creates notes/tags/open tickets atomically and reuses the new customer', async () => {
    const rows = [row('Missed chat', { tags: ['Cipiti'], internal_note: 'Private transcript\nLine two', cipiti_chat_id: 'chat-1' }), row('Second follow-up')];
    const before = await count();
    const preview = await request('preview', rows);
    expect(preview.status).toBe(200);
    expect((await preview.json() as any).rows.map((r: any) => r.customer)).toEqual(['new','new']);
    expect(await count()).toBe(before);
    const response = await request('create', rows); expect(response.status).toBe(200);
    const result: any = await response.json(); expect(result.created).toBe(2);
    const tickets = await sql`select customer_id,status_key,channel_id,last_inbound_email from tickets where workspace_id=${ws} and id in ${sql(result.rows.map((r: any) => r.ticket.id))}`;
    expect(new Set(tickets.map(t => t.customer_id)).size).toBe(1);
    for (const ticket of tickets) { expect(ticket.status_key).toBe('open'); expect(ticket.channel_id).toBe(inbox); expect(ticket.last_inbound_email).toBe('customer@example.test'); }
    const notes = await sql`select role,body,author_user_id from ticket_messages where workspace_id=${ws} and ticket_id=${result.rows[0].ticket.id}`;
    expect(notes).toHaveLength(1); expect(notes[0].role).toBe('note'); expect(notes[0].author_user_id).toBe(user);
    expect((await sql`select tag from ticket_tags where workspace_id=${ws} and ticket_id=${result.rows[0].ticket.id}`)[0].tag).toBe('cipiti');
    expect((await (await request('create', rows)).json() as any).created).toBe(0);
    expect(await count()).toBe(before + 2); expect(outboundCalls).toBe(0);
  });
  it('deduplicates chat IDs across edited files and concurrent uploads, without crossing workspaces', async () => {
    expect((await (await request('create', [row('Changed subject', { cipiti_chat_id: 'chat-1' })])).json() as any).created).toBe(0);
    const rows = [row('Concurrent', { cipiti_chat_id: 'chat-concurrent' })];
    const results = await Promise.all([request('create', rows),request('create', rows)]);
    expect(results.map(r => r.status)).toEqual([200,200]);
    expect((await Promise.all(results.map(r => r.json())) as any[]).map(r => r.created).sort()).toEqual([0,1]);
    expect((await (await request('create', rows, foreign, other)).json() as any).created).toBe(1);
  });
  it('rejects bad rows, missing permissions, unknown tags and foreign or inactive inboxes without creating tickets', async () => {
    const before = await count();
    for (const rows of [[row('Valid'),row('Bad',{email:'invalid'})], [row('Bad',{tags:['not-a-tag']})],
      [row('Bad',{category:'not-a-category'})], Array.from({length:101},()=>row('Too many'))]) {
      expect((await request('create', rows)).status).toBe(400);
    }
    expect((await request('create',[row('Foreign')],foreign)).status).toBe(409);
    await sql`update channels set status='inactive' where id=${inbox}`;
    expect((await request('create',[row('Inactive')])).status).toBe(409);
    await sql`update channels set status='active' where id=${inbox}`;
    expect((await app.request('/api/v1/ticket-imports/create',{method:'POST'})).status).toBe(401);
    await sql`update roles set is_admin=false,permissions=${sql.json({'tickets.view_all':true,'customers.view':true,'customers.edit':true})} where id=${adminRole}`;
    try { expect((await request('create',[row('Denied')])).status).toBe(403); }
    finally { await sql`update roles set is_admin=true,permissions=null where id=${adminRole}`; }
    expect(await count()).toBe(before);
  });
  it('rolls back a whole batch if a later insert fails, and permits a safe retry', async () => {
    const before = await count();
    await sql`create or replace function test_import_failure() returns trigger language plpgsql as $$
      begin if new.subject = 'Import failure fixture' then raise exception 'fixture'; end if; return new; end $$`;
    await sql`create trigger test_import_failure before insert on tickets for each row execute function test_import_failure()`;
    const rows = [row('Before failure', {email:'rollback@example.test'}),row('Import failure fixture')];
    try { expect((await request('create',rows)).status).toBe(500); expect(await count()).toBe(before); }
    finally { await sql`drop trigger test_import_failure on tickets`; await sql`drop function test_import_failure()`; }
    expect((await sql`select id from customers where workspace_id=${ws} and email='rollback@example.test'`).length).toBe(0);
    expect((await (await request('create',rows)).json() as any).created).toBe(2);
  });
  it('enforces tag and note permissions and hides duplicate ticket identifiers outside assigned scope', async () => {
    const rows = [row('Scoped duplicate',{cipiti_chat_id:'scoped-chat'})];
    const created: any = await (await request('create',rows)).json();
    await sql`update tickets set assigned_user_id=null where id=${created.rows[0].ticket.id} and workspace_id=${ws}`;
    const permissions = { 'tickets.view_assigned':true,'tickets.create':true,'customers.view':true,'customers.edit':true };
    await sql`update roles set is_admin=false,permissions=${sql.json(permissions)} where id=${adminRole}`;
    try {
      expect((await request('create',[row('Note denied',{internal_note:'Private'})])).status).toBe(403);
      expect((await request('create',[row('Tag denied',{tags:['cipiti']})])).status).toBe(403);
      const result: any = await (await request('create',rows)).json();
      expect(result.created).toBe(0); expect(result.rows[0].ticket).toBeNull();
    } finally { await sql`update roles set is_admin=true,permissions=null where id=${adminRole}`; }
  });
  it('preserves an existing secondary email as the reply target without changing the primary', async () => {
    const { addContact } = await import('./lib/customer-contacts.js');
    const [customer] = await sql`select id from customers where workspace_id=${ws} and email='customer@example.test'`;
    await addContact(sql, { workspaceId: ws, customerId: customer.id, kind: 'email', value: 'secondary@example.test' });
    const response: any = await (await request('create',[row('Secondary',{email:'secondary@example.test'})])).json();
    const { ticketReplyRecipients } = await import('./lib/email-recipients.js');
    const recipients = await ticketReplyRecipients(ws, response.rows[0].ticket.id);
    expect(recipients.to).toEqual(['secondary@example.test']);
    expect((await sql`select email from customers where id=${customer.id}`)[0].email).toBe('customer@example.test');
  });
  it('accepts 100 tickets and suppresses identical rows within a file', async () => {
    const rows = Array.from({length:100},(_,i)=>row(`Batch ${i}`));
    expect((await (await request('create',rows)).json() as any).created).toBe(100);
    expect((await (await request('create',[row('Repeat'),row('Repeat')])).json() as any).created).toBe(1);
    expect(outboundCalls).toBe(0);
  }, 30000);
});
