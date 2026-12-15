import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { genericDetails, rankReplies, previousReplyMaterial, searchReplyHistory } from './lib/previous-replies.js';
import * as history from './lib/previous-replies.js';
import * as feedback from './lib/reply-feedback.js';
import { historicalReferences } from './lib/reply-evidence.js';

it('requires meaningful overlap and ranks query/response pairs', () => {
  expect(rankReplies('hello please help', [{ subject: 'hello please help', question: '' }])).toEqual([]);
  const rows = [{ id: 1, subject: 'withdrawal delayed', question: 'bank transfer pending' },
    { id: 2, subject: 'bonus missing', question: 'spin reward missing' }];
  expect(rankReplies('bank transfer withdrawal delayed', rows).map(r => r.id)).toEqual([1]);
});
it('finds a past ticket for a long message and ignores everyday words in other languages', () => {
  // A long message (signature, quoted history) shares only a few topic words.
  const long = 'withdrawal pending bank transfer ' + Array.from({ length: 40 }, (_, i) => 'filler' + i).join(' ');
  expect(rankReplies(long, [{ id: 1, subject: 'withdrawal pending', question: 'my bank transfer has not arrived' }]).map(r => r.id)).toEqual([1]);
  expect(rankReplies(long, [{ id: 2, subject: 'withdrawal question', question: 'bonus terms' }])).toEqual([]);
  // Shared filler words are not a match; shared topic words are.
  const spanish = 'No puedo retirar, que hago para cobrar';
  expect(rankReplies(spanish, [{ id: 3, subject: 'Bono de bienvenida', question: 'que hago para activar el bono' }])).toEqual([]);
  expect(rankReplies(spanish, [{ id: 4, subject: 'No puedo retirar', question: 'quiero cobrar mi saldo' }]).map(r => r.id)).toEqual([4]);
});
it('removes known customer details without replacing substrings in ordinary words', () => {
  const text = genericDetails('Hi Ann Lee. Annex: ann@example.com, TK-123, https://site.test/private/123, 123456789.',
    { first_name: 'Ann', last_name: 'Lee', email: 'ann@example.com' }, 'TK-123');
  expect(text).toContain('Hi {name}. Annex:');
  expect(text).not.toContain('ann@example.com');
  expect(text).not.toContain('@example.com');
  expect(text).not.toContain('TK-123');
  expect(text).not.toContain('https://');
  expect(text).not.toContain('123456789');
  expect(genericDetails('Hi Name {name}', { first_name: 'Name' }, 'TK-1')).toBe('Hi {name} {name}');
});

(process.env.RUN_DB_TESTS ? describe : describe.skip)('previous reply API', () => {
  let app: typeof import('./index.js').default;
  let sql: ReturnType<typeof import('./lib/db.js').getDb>;
  let ws: string, other: string, user: string, token: string, target: string, foreign: string;
  let createSpy: any;
  const fixtures: Record<string, string> = {};
  const run = crypto.randomUUID();
  const request = (action: string, ticketId = target, text = 'Hi Alice, your reference is 123456789.') => app.request('/api/v1/ai/messages', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': ws, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ticketId, messages: [{ role: 'user', content: text }] }),
  });
  beforeAll(async () => {
    app = (await import('./index.js')).default;
    sql = (await import('./lib/db.js')).getDb();
    const { auth } = await import('./lib/auth.js');
    const signup = await auth.api.signUpEmail({ body: { email: `previous-${run}@t.test`, password: 'test-password-12345', name: 'Test Agent' } });
    user = signup.user.id; token = signup.token!;
    [ws, other] = await Promise.all(['a','b'].map(async key => (await sql`select provision_brand('Previous replies test', ${'previous-' + key + run}) as id`)[0].id));
    const [role] = await sql`select id from roles where workspace_id=${ws} and is_admin=true limit 1`;
    await sql`insert into workspace_members(workspace_id,user_id,role_id,active) values (${ws},${user},${role.id},true)`;
    await sql`update workspaces set ai_credits_micro=10000000 where id=${ws}`;
    for (const key of ['target','match','brand','market','deleted','note','foreign','erased','old']) {
      const workspace = key === 'foreign' ? other : ws;
      const [customer] = await sql`insert into customers(workspace_id,display_id,first_name,last_name,brand,jurisdiction)
        values (${workspace},${'C-' + key},'Alice','Private',${key === 'brand' ? 'Other' : 'Test'},${key === 'market' ? 'MT' : 'GB'}) returning id`;
      const [ticket] = await sql`insert into tickets(workspace_id,display_id,subject,customer_id,status_key,priority_key)
        values (${workspace},${'TK-' + key},${key === 'old' ? 'cashout queued' : 'bank transfer withdrawal delayed'},${customer.id},${key === 'target' ? 'open' : 'resolved'},'normal') returning id`;
      fixtures[key] = ticket.id;
      await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,created_at) values
        (${workspace},${ticket.id},'customer','Alice',${key === 'old' ? 'payout pending' : 'bank transfer withdrawal delayed'},now()-interval '2 years'),
        (${workspace},${ticket.id},${key === 'note' ? 'note' : 'agent'},'Agent','Hi Alice Private. Check your bank transfer reference 123456789.',now()-interval '1 minute')`;
      if (key === 'deleted') await sql`update tickets set deleted_at=now() where id=${ticket.id}`;
      if (key === 'erased') await sql`update customers set erased_at=now() where id=${customer.id}`;
    }
    // A relevant question is older than 200 newer, unrelated tickets.
    await sql`insert into tickets(workspace_id,display_id,subject,customer_id,status_key,priority_key)
      select ${ws},'TK-noise-' || n,'bonus reward promotion',customer_id,'resolved','normal'
      from tickets cross join generate_series(1,5000) n where id=${fixtures.target}`;
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body)
      select ${ws},id,'customer','Alice','bonus reward promotion' from tickets
      where workspace_id=${ws} and display_id like 'TK-noise-%'`;
    await sql`analyze tickets`;
    await sql`analyze ticket_messages`;
    target = fixtures.target; foreign = fixtures.foreign;
    const { anthropic } = await import('./lib/anthropic.js');
    createSpy = spyOn(anthropic.messages, 'create');
  }, 30000); // Seeds 5,000 history rows to exercise search beyond recent tickets.
  beforeEach(async () => {
    await sql`update tickets set status_key='resolved' where id=${fixtures.match}`;
    await sql`update tickets set subject='bank transfer withdrawal delayed' where id=${fixtures.target}`;
    await sql`update ticket_messages set body='bank transfer withdrawal delayed' where ticket_id=${fixtures.target} and role='customer'`;
    await sql`update customers set erased_at=null where id=(select customer_id from tickets where id=${fixtures.match})`;
    await sql`update workspaces set ai_credits_micro=10000000 where id=${ws}`;
    await sql`delete from ai_usage_log where workspace_id=${ws}`;
    await sql`delete from rate_limit_hits where bucket=${'ai-assistant:' + ws + ':' + user}`;
    createSpy.mockReset();
    // Only reply writing may reach the provider; the history search never does.
    createSpy.mockImplementation(async (args: any) => {
      const tool = args.tool_choice.name;
      expect(tool).not.toContain('reply_search');
      const input = { customerReply: 'Hi {name}, please check {transaction_reference}.', referenceIds: [], internalNotes: ['Check current policy.'] };
      return { id: 'previous-test', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: tool, input }], usage: { input_tokens: 20, output_tokens: 20 } };
    });
  });
  afterAll(async () => {
    createSpy?.mockRestore();
    if (sql && ws && other) await sql`delete from workspaces where id in (${ws},${other})`;
    if (sql && user) await sql`delete from users where id=${user}`;
  });
  it('rejects another workspace ticket and excludes other brands, markets, deleted records and notes', async () => {
    expect((await request('similar_reply', foreign)).status).toBe(404);
    const res = await request('similar_reply');
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(data.examples.map((e: any) => e.id)).toEqual(['TK-match']);
    expect(data.suggestionId).toBeString();
    const [snapshot] = await sql`select reply from ai_reply_suggestions where id=${data.suggestionId} and workspace_id=${ws}`;
    expect(snapshot.reply).toBe(data.text);
    expect(JSON.stringify(data.examples)).not.toContain('Alice');
    expect(JSON.stringify(data.examples)).not.toContain('123456789');
    const context=await previousReplyMaterial(ws,target,false);
    const examples=await searchReplyHistory(ws,context!.ticket,context!.query);
    const refs=await historicalReferences(ws,examples,context!.ticket);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs[0]).toMatchObject({kind:'ticket',warnings:['Previous replies are wording examples, not current policy.']});
    expect(refs[0].entityId).toBeTruthy();expect(refs[0].datedAt).toBeTruthy();expect(refs[0].market).toBeTruthy();
    expect(await historicalReferences(other,examples,context!.ticket)).toEqual([]);
    expect(await historicalReferences(ws,examples,{brand:'Other brand',jurisdiction:context!.ticket.jurisdiction})).toEqual([]);
    expect(createSpy.mock.calls.at(-1)[0].system).toContain('ONLY published knowledge');
  });
  it('returns no-match feedback without calling the provider', async () => {
    await sql`update tickets set status_key='open' where id=${fixtures.match}`;
    const data: any = await (await request('similar_reply')).json();
    expect(data.text).toBe(''); expect(data.examples).toEqual([]); expect(data.cost_micro).toBe(0);
    expect(createSpy).not.toHaveBeenCalled();
  });
  it('lists matching past replies for free: no provider, no credit, no usage record', async () => {
    const list = (ticketId = target, workspace = ws) => app.request(`/api/v1/tickets/${ticketId}/previous-replies`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': workspace } });
    await sql`update workspaces set ai_credits_micro=0 where id=${ws}`;
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const data: any = await res.json();
    expect(data.examples.map((e: any) => e.id)).toEqual(['TK-match']);
    expect(Object.keys(data.examples[0]).sort()).toEqual(['id', 'question', 'reply', 'title', 'truncated']);
    expect(data.examples[0].truncated).toBe(false);
    // Other customers' details arrive as placeholders the agent must fill in.
    expect(data.examples[0].reply).toContain('{name}');
    expect(JSON.stringify(data)).not.toContain('Alice');
    expect(JSON.stringify(data)).not.toContain('123456789');
    expect(createSpy).not.toHaveBeenCalled();
    expect(await sql`select 1 from ai_usage_log where workspace_id=${ws}`).toHaveLength(0);
    // Another brand's ticket, a missing ticket and a foreign workspace are refused.
    expect((await list(foreign)).status).toBe(404);
    expect((await list('not-a-ticket')).status).toBe(404);
    expect((await list(target, other)).status).toBe(403);
    // An erased customer's replies are never offered.
    await sql`update customers set erased_at=now() where id=(select customer_id from tickets where id=${fixtures.match})`;
    expect((await (await list()).json() as any).examples).toEqual([]);
  });
  it('checks again after the search: an erasure or a ticket change during it returns nothing', async () => {
    const list = () => app.request(`/api/v1/tickets/${target}/previous-replies`, { headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': ws } });
    const original = history.searchReplyHistory;
    let during: () => Promise<unknown> = async () => {};
    const search = spyOn(history, 'searchReplyHistory').mockImplementation(async (...args) => {
      const found = await original(...args);
      await during();
      return found;
    });
    try {
      expect((await (await list()).json() as any).examples.map((e: any) => e.id)).toEqual(['TK-match']);
      during = () => sql`update customers set erased_at=now() where id=(select customer_id from tickets where id=${fixtures.match})`;
      expect((await (await list()).json() as any).examples).toEqual([]);
      await sql`update customers set erased_at=null where id=(select customer_id from tickets where id=${fixtures.match})`;
      during = () => sql`update tickets set subject='bank transfer withdrawal delayed again' where id=${target}`;
      // A changed ticket is reported as such, not as 'no matches'.
      const changed = await list();
      expect(changed.status).toBe(409);
      expect((await changed.json() as any).examples).toBeUndefined();
    } finally { search.mockRestore(); }
  });
  it('marks a reply that is longer than the stored excerpt', async () => {
    const [reply] = await sql`select id, body from ticket_messages where ticket_id=${fixtures.match} and role='agent'`;
    await sql`update ticket_messages set body=${'Check your bank transfer. ' + 'More detail. '.repeat(400) + 'Final sentence.'} where id=${reply.id}`;
    try {
      const res = await app.request(`/api/v1/tickets/${target}/previous-replies`, { headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': ws } });
      const [example] = (await res.json() as any).examples;
      expect(example.truncated).toBe(true);
      expect(example.reply).not.toContain('Final sentence.');
    } finally { await sql`update ticket_messages set body=${reply.body} where id=${reply.id}`; }
  });
  it('only shows other tickets to roles that may view all tickets', async () => {
    const [admin] = await sql`select role_id from workspace_members where workspace_id=${ws} and user_id=${user}`;
    const [role] = await sql`insert into roles(workspace_id,name,is_admin,permissions)
      select ${ws},'Assigned only',false,${sql.json({ 'tickets.view_assigned': true })} returning id`;
    await sql`update workspace_members set role_id=${role.id} where workspace_id=${ws} and user_id=${user}`;
    await sql`update tickets set assigned_user_id=${user} where id=${target}`;
    try {
      const res = await app.request(`/api/v1/tickets/${target}/previous-replies`, { headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': ws } });
      expect(res.status).toBe(403);
    } finally {
      await sql`update workspace_members set role_id=${admin.role_id} where workspace_id=${ws} and user_id=${user}`;
      await sql`update tickets set assigned_user_id=null where id=${target}`;
      await sql`delete from roles where id=${role.id}`;
    }
  });
  it('uses the history indexes and bounds lookup time with 5,000 newer questions', async () => {
    const context = await previousReplyMaterial(ws, target, false);
    const start = performance.now();
    const matches = await searchReplyHistory(ws, context!.ticket, 'cashout queued payout pending');
    const elapsed = performance.now() - start;
    expect(matches.map(m => m.id)).toContain('TK-old');
    expect(elapsed).toBeLessThan(4000);
    console.log(`Indexed history lookup across 5,000 newer questions: ${Math.round(elapsed)} ms`);
    const plan = await sql`explain (format json) select id from ticket_messages
      where workspace_id=${ws} and role='customer' and deleted_at is null and merged_from_id is null
        and to_tsvector('simple',left(body,8000)) @@ to_tsquery('simple','payout | pending')`;
    expect(JSON.stringify(plan)).toContain('reply_customer_text_search');
    const subjectPlan = await sql`explain (format json) select id from tickets
      where workspace_id=${ws} and deleted_at is null and merged_into_id is null and status_key in ('resolved','closed')
        and to_tsvector('simple',left(subject,1000)) @@ to_tsquery('simple','cashout | queued')`;
    expect(JSON.stringify(subjectPlan)).toContain('reply_ticket_subject_search');
  });
  it('returns the paid reply without rating controls when optional snapshot storage fails', async () => {
    const snapshot = spyOn(feedback, 'recordReplySuggestion').mockRejectedValue(new Error('lock timeout'));
    try {
      const res = await request('similar_reply');
      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.text).toBe('Hi {name}, please check {transaction_reference}.');
      expect(data.suggestionId).toBeUndefined();
      expect(data.internal.notes).toContain('Check current policy.');
      expect(data.cost_micro).toBeGreaterThan(0);
    } finally { snapshot.mockRestore(); }
  });
  it('does not call the provider when credit is exhausted', async () => {
    await sql`update workspaces set ai_credits_micro=0 where id=${ws}`;
    expect((await request('similar_reply')).status).toBe(402);
    expect(createSpy).not.toHaveBeenCalled();
  });
  it('generalizes templates and requires admin permission', async () => {
    expect((await request('generic_template')).status).toBe(200);
    const sent = createSpy.mock.calls.at(-1)[0].messages[0].content;
    expect(sent).not.toContain('Alice'); expect(sent).not.toContain('123456789');
    const [role] = await sql`select id from roles where workspace_id=${ws} and is_admin=false limit 1`;
    await sql`update workspace_members set role_id=${role.id} where workspace_id=${ws} and user_id=${user}`;
    expect((await request('generic_template')).status).toBe(403);
  });
  it('blocks unfinished template fields in text and encoded HTML before sending', async () => {
    for (const content of [{ body: 'Hello {name}' }, { body: 'Done', body_html: '<p>&#123;transaction_reference&#125;</p>' }]) {
      const res = await app.request(`/api/v1/tickets/${target}/messages`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': ws, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'agent', ...content }) });
      expect(res.status).toBe(400);
      expect((await res.json() as any).error).toContain('placeholders');
    }
  });
});
