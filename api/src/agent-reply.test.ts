// Agent-reply email delivery — DB-backed (RUN_DB_TESTS). Posts agent replies
// and internal notes through POST /tickets/:id/messages with Postmark mocked,
// asserting: a public reply emails the customer and stamps the threading
// Message-Id; an internal note never emails; no-email customers are blocked
// before saving; hard-bounced addresses are not emailed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';

// Hermetic env so imports resolve; force Postmark "configured" + a fallback
// sender so the send path runs and getOutboundFrom falls back cleanly.
process.env.DATABASE_URL ||= 'postgresql://u:p@localhost:5432/test?sslmode=require';
process.env.BETTER_AUTH_SECRET ||= 'test-better-auth-secret-0123456789abcdef';
process.env.ANTHROPIC_API_KEY ||= 'anthropic-key-placeholder-0123456789';
process.env.POSTMARK_INBOUND_SECRET ||= 'inbound-secret-0123456789';
process.env.POSTMARK_SERVER_TOKEN = 'test-server-token';
process.env.POSTMARK_OUTBOUND_FROM = 'support@maestro.test';

const runDbTests = process.env.RUN_DB_TESTS ? describe : describe.skip;

runDbTests('agent-reply email delivery (DB-backed)', () => {
  let app: { request: (path: string, init?: RequestInit) => Promise<Response> };
  let sql: ReturnType<typeof import('./lib/db.js').getDb>;

  const RUN = Date.now();
  const admin = { email: `ar-admin-${RUN}@t.test` } as Record<string, string>;
  const ctx = {} as Record<string, string>;

  const realFetch = globalThis.fetch;
  const providerId = '883953f4-6105-42a2-a16a-77a8eac79483';
  let postmarkCalls = 0;
  let lastBody: any = null;
  let failMail = false;
  let refuseMail = false;
  let rejectedSender = '';
  let mailGate: Promise<void> | null = null;

  beforeEach(() => {
    postmarkCalls = 0; lastBody = null; failMail = false; refuseMail = false; mailGate = null; rejectedSender = '';
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.postmarkapp.com/email')) {
        postmarkCalls++;
        lastBody = JSON.parse(String(init?.body ?? '{}'));
        if (rejectedSender && lastBody.From.includes(rejectedSender)) return new Response(JSON.stringify({ErrorCode:400,Message:'Sender signature rejected'}), {status:422});
        if (mailGate) await mailGate;
        if (refuseMail) return new Response(JSON.stringify({ ErrorCode: 422, Message: 'Rejected for test' }), { status: 422 });
        if (failMail) return new Response('Mail service unavailable', { status: 503 });
        return new Response(JSON.stringify({ MessageID: providerId, SubmittedAt: '2026-01-01T00:00:00Z', To: 'x', ErrorCode: 0, Message: 'OK' }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return realFetch(input as any, init);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  async function signUp(email: string): Promise<{ id: string; token: string }> {
    const { auth } = await import('./lib/auth.js');
    const r: any = await auth.api.signUpEmail({ body: { email, password: 'password-12345', name: 'Reply Agent' }, returnHeaders: true });
    return { id: r.response.user.id, token: r.response.token };
  }
  function as(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${admin.token}`);
    headers.set('X-Workspace-Id', ctx.wsId);
    headers.set('Content-Type', 'application/json');
    return app.request(path, { ...init, headers });
  }
  async function seedTicket(display: string, opts: { email: string | null; bounce?: string | null }): Promise<string> {
    const [cust] = await sql<{ id: string }[]>`
      insert into customers (workspace_id, display_id, first_name, email, email_bounce_state)
      values (${ctx.wsId}, ${'C-' + display}, 'C', ${opts.email}, ${opts.bounce ?? 'none'}) returning id
    `;
    const [t] = await sql<{ id: string }[]>`
      insert into tickets (workspace_id, display_id, subject, customer_id, status_key, priority_key)
      values (${ctx.wsId}, ${display}, 'Need help', ${cust.id}, 'open', 'normal') returning id
    `;
    return t.id;
  }

  beforeAll(async () => {
    app = (await import('./index.js')).default as typeof app;
    sql = (await import('./lib/db.js')).getDb();
    const ua = await signUp(admin.email);
    admin.userId = ua.id; admin.token = ua.token;
    const [{ provision_brand: wsId }] = await sql<{ provision_brand: string }[]>`select provision_brand(${'ar-' + RUN}, ${'ar-' + RUN}) as provision_brand`;
    ctx.wsId = wsId;
    const [adminRole] = await sql<{ id: string }[]>`select id from roles where workspace_id = ${wsId} and is_admin = true limit 1`;
    await sql`insert into workspace_members (workspace_id, user_id, role_id, active) values (${wsId}, ${admin.userId}, ${adminRole.id}, true)`;
  }, 30000);

  afterAll(async () => {
    if (ctx.wsId) await sql`delete from workspaces where id = ${ctx.wsId}`;
    if (admin.userId) await sql`delete from users where id = ${admin.userId}`;
  });

  it('emails the customer on a public reply and stamps the threading Message-Id', async () => {
    const email = `cust1-${RUN}@acme.test`;
    const tid = await seedTicket(`AR-${RUN}-1`, { email });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Here is your answer.' }) });
    expect(res.status).toBe(201);
    const { message, delivery } = await res.json() as any;
    expect(delivery.emailed).toBe(true);
    expect(postmarkCalls).toBe(1);
    expect(lastBody.To).toBe(email);
    // First message on an agent-created ticket: nothing to reply to, so no "Re:".
    expect(lastBody.Subject).toBe('Need help');
    // The reply row carries the RFC Message-Id so a customer reply threads back.
    const [row] = await sql<{ external_message_id: string | null }[]>`
      select external_message_id from ticket_messages where id = ${message.id}
    `;
    expect(row.external_message_id).toMatch(/^<.+@.+>$/);
    // A follow-up continues the conversation the first email started.
    const next = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'One more thing.' }) });
    expect(next.status).toBe(201);
    expect(lastBody.Subject).toBe('Re: Need help');
  });

  it('keeps the plain subject until an email is sent, and replies to a customer with Re:', async () => {
    const noted = await seedTicket(`AR-${RUN}-note-first`, { email: `note-first-${RUN}@acme.test` });
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body) values (${ctx.wsId},${noted},'note','Agent','Internal only')`;
    // Neither a forward to a third party nor a refused send reached the customer.
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,external_message_id,forwarded_from_ticket_ids,email_metadata)
      values (${ctx.wsId},${noted},'agent','Agent','Forwarded',${`<fwd-${RUN}@acme.test>`},${[noted]},${sql.json({ status: 'sent', delivery_state: 'sent' })})`;
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,email_metadata)
      values (${ctx.wsId},${noted},'agent','Agent','Refused',${sql.json({ status: 'saved', delivery_state: 'failed' })})`;
    expect((await as(`/api/v1/tickets/${noted}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Hello' }) })).status).toBe(201);
    expect(lastBody.Subject).toBe('Need help');
    // An unconfirmed send may have arrived, so the next message is a follow-up.
    const unsure = await seedTicket(`AR-${RUN}-unsure-first`, { email: `unsure-first-${RUN}@acme.test` });
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,email_metadata)
      values (${ctx.wsId},${unsure},'agent','Agent','Timed out',${sql.json({ status: 'saved', delivery_state: 'unknown' })})`;
    expect((await as(`/api/v1/tickets/${unsure}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Hello again' }) })).status).toBe(201);
    expect(lastBody.Subject).toBe('Re: Need help');
    // Older rows may record only the sent status; the editor shows Reply for them too.
    const statusOnly = await seedTicket(`AR-${RUN}-status-only`, { email: `status-only-${RUN}@acme.test` });
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,email_metadata)
      values (${ctx.wsId},${statusOnly},'agent','Agent','Earlier message',${sql.json({ status: 'sent' })})`;
    expect((await as(`/api/v1/tickets/${statusOnly}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Follow-up' }) })).status).toBe(201);
    expect(lastBody.Subject).toBe('Re: Need help');
    const inbound = await seedTicket(`AR-${RUN}-cust-first`, { email: `cust-first-${RUN}@acme.test` });
    await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body) values (${ctx.wsId},${inbound},'customer','Customer','Help me')`;
    expect((await as(`/api/v1/tickets/${inbound}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Hello' }) })).status).toBe(201);
    expect(lastBody.Subject).toBe('Re: Need help');
  });

  async function failedReply(suffix: string) {
    await sql`delete from rate_limit_hits where bucket=${`reply-retry:${ctx.wsId}:${admin.userId}`}`;
    const tid = await seedTicket(`AR-${RUN}-${suffix}`, { email: `${suffix}-${RUN}@acme.test` });
    refuseMail = true;
    const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Original answer', body_html: '<p><strong>Original answer</strong></p>' }) });
    expect(response.status).toBe(201);
    const { message, delivery } = await response.json() as any;
    expect(delivery.emailed).toBe(false);
    expect(message.email_metadata.delivery_state).toBe('failed');
    refuseMail = false;
    return { tid, message, path: `/api/v1/tickets/${tid}/messages/${message.id}/retry` };
  }

  function receipt(body = lastBody, patch = {}) {
    return { RecordType: 'Delivery', MessageStream: 'outbound', MessageID: providerId,
      Recipient: body.To.split(',')[0], DeliveredAt: '2026-10-16T12:01:00Z', Metadata: body.Metadata, ...patch };
  }
  function deliver(payload = receipt(), authenticated = true) {
    return app.request('/api/v1/webhooks/postmark/delivery', { method: 'POST', body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json', ...(authenticated ? {
        Authorization: `Basic ${btoa(`postmark:${process.env.POSTMARK_INBOUND_SECRET}`)}`,
      } : {}) } });
  }

  it('recovers a lost send response, restores threading and blocks duplicate sending', async () => {
    failMail = true;
    const tid = await seedTicket(`AR-${RUN}-delivery-recovery`, { email: `delivery-${RUN}@acme.test` });
    const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Answer' }) });
    const { message } = await response.json() as any;
    expect(message.email_metadata.delivery_state).toBe('unknown');
    const payload = receipt();
    expect((await deliver(payload)).status).toBe(200);
    expect((await deliver(payload)).status).toBe(200);
    const [row] = await sql`select external_message_id,email_metadata from ticket_messages where id=${message.id}`;
    expect(row.email_metadata.status).toBe('sent');
    expect(row.email_metadata.delivered_recipients).toEqual({ [payload.Recipient]: payload.DeliveredAt });
    expect(row.external_message_id).toBe(lastBody.Headers.find((h:any)=>h.Name==='Message-Id').Value);
    expect((await as(`/api/v1/tickets/${tid}/messages/${message.id}/retry`, { method: 'POST' })).status).toBe(409);
    expect(postmarkCalls).toBe(1);
  });

  it.each([false, true])('keeps concurrent receipts before the send finishes (response lost: %s)', async lost => {
    failMail = lost;
    const email = `race-${lost}-${RUN}@acme.test`, extra = 'copy@example.test';
    const tid = await seedTicket(`AR-${RUN}-delivery-race-${lost}`, { email });
    const [source] = await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,email_metadata)
      values(${ctx.wsId},${tid},'customer','Customer','Question',${sql.json({status:'received',from:email,to:['support@maestro.test'],cc:[extra]})}) returning id`;
    let release!: () => void;
    mailGate = new Promise<void>(resolve => { release = resolve; });
    const sending = as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Answer',
      email_recipients:{source_message_id:source.id,to:[email],cc:[extra],mode:'reply_all'} }) });
    try {
      for (let i = 0; i < 100 && !lastBody; i++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(lastBody.Metadata.send_attempt_id).toBeTruthy();
      const results = await Promise.all([deliver(), deliver(receipt(lastBody, {Recipient:extra}))]);
      expect(results.map(r=>r.status)).toEqual([200,200]);
    } finally { release(); }
    const { message, delivery } = await (await sending).json() as any;
    expect(delivery.emailed).toBe(true);
    expect(message.email_metadata.cc).toEqual([extra]);
    expect(Object.keys(message.email_metadata.delivered_recipients)).toHaveLength(2);
  });

  it('rejects unauthenticated and malformed receipts and ignores mismatched references', async () => {
    const { message } = await failedReply('delivery-guards');
    const payload = receipt();
    expect((await deliver(payload, false)).status).toBe(401);
    expect((await deliver({...payload, DeliveredAt:'invalid'})).status).toBe(400);
    for (const patch of [{ Recipient:'stranger@example.test' }, { Metadata:{} },
      {Metadata:{...payload.Metadata,workspace_id:crypto.randomUUID()}},
      {Metadata:{...payload.Metadata,send_attempt_id:crypto.randomUUID()}}]) {
      expect((await (await deliver({...payload,...patch})).json() as any).matched).toBe(false);
    }
    await sql`update ticket_messages set deleted_at=now() where id=${message.id}`;
    expect((await (await deliver(payload)).json() as any).matched).toBe(false);
  });

  it('ignores a different provider message, stale retry attempts and erased content', async () => {
    const { tid, message, path } = await failedReply('delivery-stale');
    const previous = receipt();
    const retried = await as(path, {method:'POST'});
    expect((await retried.json() as any).delivery.emailed).toBe(true);
    expect((await (await deliver(previous)).json() as any).matched).toBe(false);
    const current = receipt();
    expect((await (await deliver({...current,MessageID:crypto.randomUUID()})).json() as any).matched).toBe(false);
    const [before] = await sql`select email_metadata from ticket_messages where id=${message.id}`;
    expect(before.email_metadata.delivered_recipients).toBeUndefined();
    expect((await (await deliver(current)).json() as any).matched).toBe(true);
    await sql`update customers set erased_at=now() where id=(select customer_id from tickets where id=${tid})`;
    expect((await (await deliver(current)).json() as any).matched).toBe(false);
    await sql`update ticket_messages set body='[erased]',body_html=null,email_metadata=null where id=${message.id}`;
    expect((await (await deliver(current)).json() as any).matched).toBe(false);
    const [erased] = await sql`select email_metadata from ticket_messages where id=${message.id}`;
    expect(erased.email_metadata).toBeNull();
  });

  it('returns 500 on receipt storage failure so Postmark can retry', async () => {
    const delivery = await import('./lib/postmark-delivery.js');
    const handler = spyOn(delivery, 'processDeliveryEvent').mockRejectedValue(new Error('Temporary storage failure'));
    try {
      expect((await deliver({ RecordType:'Delivery',MessageStream:'outbound',MessageID:providerId,
        Recipient:'test@example.test',DeliveredAt:'2026-10-16T12:01:00Z',Metadata:{} })).status).toBe(500);
    } finally { handler.mockRestore(); }
  });

  it('retries the same message and saved email content once, without another thread row', async () => {
    const { tid, message, path } = await failedReply('retry-original');
    const original = { ...lastBody };
    await sql`update tickets set subject='Changed subject' where id=${tid}`;
    const response = await as(path, { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect((await response.json() as any).delivery.emailed).toBe(true);
    for (const key of ['To', 'Cc', 'TextBody', 'HtmlBody', 'Subject']) expect(lastBody[key]).toEqual(original[key]);
    expect(postmarkCalls).toBe(2);
    const rows = await sql`select id,external_message_id,email_metadata from ticket_messages where workspace_id=${ctx.wsId} and ticket_id=${tid}`;
    expect(rows).toHaveLength(1); expect(rows[0].id).toBe(message.id);
    expect(rows[0].email_metadata.status).toBe('sent'); expect(rows[0].external_message_id).toBeTruthy();
    expect((await as(path, { method: 'POST' })).status).toBe(409);
    expect(postmarkCalls).toBe(2);
  });

  it('allows only one concurrent retry', async () => {
    const { path } = await failedReply('retry-concurrent');
    let release!: () => void;
    mailGate = new Promise<void>(resolve => { release = resolve; });
    const first = as(path, { method: 'POST' });
    try {
      for (let i = 0; i < 100 && postmarkCalls < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(postmarkCalls).toBe(2);
      const second = await as(path, { method: 'POST' });
      const data = await second.json() as any;
      expect(second.status === 409 || data.delivery?.emailed === false).toBe(true);
      expect(postmarkCalls).toBe(2);
    } finally { release(); await first; }
  });

  it('retains reply-all recipients, original threading and the same attached files on retry', async () => {
    await sql`delete from rate_limit_hits where bucket=${`reply-retry:${ctx.wsId}:${admin.userId}`}`;
    const email = `retry-files-${RUN}@acme.test`, cc = `retry-copy-${RUN}@acme.test`;
    const tid = await seedTicket(`AR-${RUN}-retry-files`, { email });
    const [source] = await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,external_message_id,email_metadata)
      values(${ctx.wsId},${tid},'customer','Customer','Question','<retry-original@example.test>',${sql.json({status:'received',from:email,to:['support@maestro.test'],cc:[cc]})}) returning id`;
    const files = [];
    for (const inline of [false, true]) {
      const [file] = await sql`insert into ticket_attachments(workspace_id,ticket_id,filename,size_bytes,storage_key,mime_type,is_inline,uploaded_by_user_id)
        values(${ctx.wsId},${tid},${inline ? 'image.png' : 'report.pdf'},4,${`retry/${crypto.randomUUID()}`},${inline ? 'image/png' : 'application/pdf'},${inline},${admin.userId}) returning id,storage_key`;
      files.push(file);
    }
    const storage = await import('./lib/r2.js');
    const store = spyOn(storage, 'attachmentsStore').mockReturnValue({ getObject: async () => ({bytes:Buffer.from('file'),contentType:null}) } as any);
    try {
      refuseMail = true;
      const sent = await as(`/api/v1/tickets/${tid}/messages`, {method:'POST',body:JSON.stringify({role:'agent',body:'Files',
        body_html:`<p>Files</p><img src="cid:${files[1].id}">`,attachment_ids:files.map(f=>f.id),
        email_recipients:{source_message_id:source.id,to:[email],cc:[cc],mode:'reply_all'}})});
      expect(sent.status).toBe(201);
      const {message} = await sent.json() as any;
      const original = {...lastBody};
      // A newer customer message must not change this email's recipients or thread.
      await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,email_metadata)
        values(${ctx.wsId},${tid},'customer','Customer','New question',${sql.json({status:'received',from:'new@example.test',to:['support@maestro.test']})})`;
      refuseMail = false;
      const retry = await as(`/api/v1/tickets/${tid}/messages/${message.id}/retry`, {method:'POST'});
      expect((await retry.json() as any).delivery.emailed).toBe(true);
      for (const key of ['To','Cc','TextBody','HtmlBody','Subject','Attachments']) expect(lastBody[key]).toEqual(original[key]);
      expect(lastBody.Attachments).toHaveLength(2);
      expect(lastBody.Attachments.find((a:any)=>a.Name==='image.png').ContentID).toBe(`cid:${files[1].id}`);
      expect(lastBody.Headers).toContainEqual({Name:'In-Reply-To',Value:'<retry-original@example.test>'});
      expect(await sql`select id from ticket_messages where ticket_id=${tid} and role='agent'`).toHaveLength(1);
      expect(await sql`select id from ticket_attachments where message_id=${message.id}`).toHaveLength(2);
    } finally { store.mockRestore(); }
  });

  it('blocks unconfirmed delivery, internal notes, deleted replies and foreign tickets', async () => {
    const { tid, message, path } = await failedReply('retry-guards');
    failMail = true;
    const response = await as(path, { method: 'POST' });
    expect((await response.json() as any).email_metadata.delivery_state).toBe('unknown');
    failMail = false;
    expect((await as(path, { method: 'POST' })).status).toBe(409);
    expect(postmarkCalls).toBe(2);
    await sql`update ticket_messages set email_metadata=email_metadata || '{"delivery_state":"failed"}'::jsonb,role='note' where id=${message.id}`;
    expect((await as(path, { method: 'POST' })).status).toBe(404);
    await sql`update ticket_messages set role='agent',deleted_at=now() where id=${message.id}`;
    expect((await as(path, { method: 'POST' })).status).toBe(404);
    await sql`update ticket_messages set deleted_at=null,body='[erased]' where id=${message.id}`;
    expect((await as(path, { method: 'POST' })).status).toBe(404);
    const other = await seedTicket(`AR-${RUN}-retry-other`, { email: `other-${RUN}@acme.test` });
    expect((await as(`/api/v1/tickets/${other}/messages/${message.id}/retry`, { method: 'POST' })).status).toBe(404);
    expect((await app.request(`/api/v1/tickets/${tid}/messages/${message.id}/retry`, { method: 'POST' })).status).toBe(401);
    expect(postmarkCalls).toBe(2);
  });

  it('rechecks suppression and refuses a changed recipient without sending', async () => {
    const { tid, path } = await failedReply('retry-recipient');
    await sql`update customers set email_bounce_state='hard' where id=(select customer_id from tickets where id=${tid})`;
    expect((await (await as(path, { method: 'POST' })).json() as any).delivery.reason).toBe('email_suppressed');
    expect(postmarkCalls).toBe(1);
    await sql`update customers set email_bounce_state='none',email='changed@example.test' where id=(select customer_id from tickets where id=${tid})`;
    await sql`update customer_contacts set value='changed@example.test' where workspace_id=${ctx.wsId}
      and customer_id=(select customer_id from tickets where id=${tid}) and kind='email' and is_primary`;
    expect((await as(path, { method: 'POST' })).status).toBe(409);
    expect(postmarkCalls).toBe(1);
  });

  it('rejects malformed saved retry recipients with a clean validation error', async () => {
    const { message, path } = await failedReply('retry-invalid');
    await sql`update ticket_messages set email_metadata=email_metadata || ${sql.json({retry_recipients:{to:['invalid']}})} where id=${message.id}`;
    expect((await as(path, {method:'POST'})).status).toBe(400);
    expect(postmarkCalls).toBe(1);
  });

  it('sends the previewed first subject exactly and rejects stale or invalid subject previews', async () => {
    const { builtinTranslate } = await import('./lib/builtin-translate.js');
    const spy = spyOn(builtinTranslate, 'translate').mockImplementation(async texts => ({ texts, flagged: false }));
    const tid = await seedTicket(`AR-${RUN}-subject-preview`, { email: `subject-preview-${RUN}@acme.test` });
    const payload = { role: 'agent', body: 'Hola', reply_language: 'Spanish', subject_translation: { original: 'Need help', text: 'Ayuda con su cuenta' } };
    const post = (body: unknown) => as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify(body) });
    try {
      const draftPath = `/api/v1/tickets/${tid}/drafts/reply`;
      const saved = await as(draftPath, { method: 'PUT', body: JSON.stringify({ version: 0, body: '<p>Keep this draft</p>', recipients: null, review: null, attachment_ids: [] }) });
      expect(saved.status).toBe(200);
      const before = (await saved.json() as { draft: { body: string; version: number } }).draft;
      expect((await post({ ...payload, role: 'note' })).status).toBe(400);
      expect((await post({ ...payload, reply_language: undefined })).status).toBe(400);
      expect((await post({ ...payload, subject_translation: { original: 'Need help', text: 'Bad\r\nSubject' } })).status).toBe(400);
      expect((await post({ ...payload, draft_version: before.version, subject_translation: { original: 'Outdated', text: 'Ayuda' } })).status).toBe(409);
      const after = (await (await as(draftPath)).json() as { draft: { body: string; version: number } }).draft;
      expect(after.body).toBe(before.body);
      expect(after.version).toBe(before.version);
      expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(0);
      const res = await post(payload);
      expect(res.status).toBe(201);
      expect((await res.json() as { subject: string }).subject).toBe(payload.subject_translation.text);
      expect(lastBody.Subject).toBe(payload.subject_translation.text);
      expect(spy.mock.calls.flatMap(call => call[0])).not.toContain(payload.subject_translation.text);
      expect(spy.mock.calls.flatMap(call => call[0])).not.toContain('Need help');
      expect((await post({ ...payload, subject_translation: { original: payload.subject_translation.text, text: 'Another subject' } })).status).toBe(409);
      expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it('translates the subject and branding with zero credit and an unavailable AI provider', async () => {
    const { anthropic } = await import('./lib/anthropic.js');
    const provider = spyOn(anthropic.messages, 'create').mockRejectedValue(new Error('AI unavailable'));
    const { builtinTranslate } = await import('./lib/builtin-translate.js');
    const spy = spyOn(builtinTranslate, 'translate');
    const words: Record<string,string> = { 'Need help':'Necesito ayuda', 'Welcome':'Bienvenido', 'Contact us':'Contáctenos', 'Regards, Jodi':'Saludos, Jodi' };
    const inputs: string[][] = [];
    spy.mockImplementation(async (texts, target) => {
      inputs.push(texts); expect(target).toBe('Spanish');
      return { texts: texts.map(s => words[s] || s), flagged: false };
    });
    await sql`update workspaces set ai_credits_micro=0, logo_url='https://brand.test/logo.png' where id=${ctx.wsId}`;
    const [template]=await sql`insert into email_brand_templates(workspace_id,name,header_text,footer_text,show_logo,is_default)
      values (${ctx.wsId},'Language test','Welcome','Contact us',true,true) returning id`;
    const [signature]=await sql`insert into email_signatures(workspace_id,user_id,name,body_text,is_default)
      values (${ctx.wsId},${admin.userId},'Language test','Regards, Jodi',true) returning id`;
    try {
      const tid=await seedTicket(`AR-${RUN}-language`,{email:`language-${RUN}@acme.test`});
      const res=await as(`/api/v1/tickets/${tid}/messages`,{method:'POST',body:JSON.stringify({role:'agent',body:'Su cuenta está lista.',reply_language:'Spanish'})});
      expect(res.status).toBe(201);
      expect((await res.json() as any).subject).toBe('Necesito ayuda');
      expect(lastBody.Subject).toBe('Necesito ayuda');
      for (const text of ['Bienvenido','Su cuenta está lista.','Saludos, Jodi','Contáctenos']) {
        expect(lastBody.TextBody).toContain(text); expect(lastBody.HtmlBody).toContain(text);
      }
      expect(lastBody.HtmlBody).toContain('src="https://brand.test/logo.png"');
      expect(inputs).toEqual([['Need help','Welcome','Regards, Jodi','Contact us']]);
      const [row]=await sql`select subject from tickets where id=${tid}`;
      expect(row.subject).toBe('Necesito ayuda');
      // Existing inbound subject stays intact for threading; branding still translates.
      const inbound=await seedTicket(`AR-${RUN}-inbound-language`,{email:`inbound-language-${RUN}@acme.test`});
      await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body) values (${ctx.wsId},${inbound},'customer','Customer','Hola')`;
      const reply=await as(`/api/v1/tickets/${inbound}/messages`,{method:'POST',body:JSON.stringify({role:'agent',body:'Hola',reply_language:'Spanish'})});
      expect(reply.status).toBe(201); expect(lastBody.Subject).toBe('Re: Need help');
      expect(inputs[1]).toEqual(['Welcome','Regards, Jodi','Contact us']);
      expect(Number((await sql`select ai_credits_micro from workspaces where id=${ctx.wsId}`)[0].ai_credits_micro)).toBe(0);
      // Neither unavailable nor flagged wrapper translations may call AI or send mail.
      await sql`update workspaces set ai_credits_micro=1000000 where id=${ctx.wsId}`;
      const [before] = await sql`select ai_credits_micro, ai_reserved_micro from workspaces where id=${ctx.wsId}`;
      const blocked = await seedTicket(`AR-${RUN}-translation-blocked`, { email: `blocked-${RUN}@acme.test` });
      for (const result of [null, { texts: ['Need help','Welcome','Regards, Jodi','Contact us'], flagged: true }]) {
        spy.mockResolvedValue(result);
        const failed = await as(`/api/v1/tickets/${blocked}/messages`, { method: 'POST',
          body: JSON.stringify({ role: 'agent', body: 'Hola', reply_language: 'Spanish' }) });
        expect(failed.status).toBe(502);
        expect((await failed.json() as any).error).toContain('Your draft has been kept');
        expect(postmarkCalls).toBe(2);
        expect(await sql`select id from ticket_messages where ticket_id=${blocked}`).toHaveLength(0);
        expect((await sql`select ai_credits_micro, ai_reserved_micro from workspaces where id=${ctx.wsId}`)[0]).toEqual(before);
      }
      expect(provider).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore(); provider.mockRestore();
      await sql`delete from email_brand_templates where id=${template.id}`;
      await sql`delete from email_signatures where id=${signature.id}`;
    }
  });

  it('sends unmodified rich replies and branding with zero AI credit and an unavailable provider', async () => {
    const { anthropic } = await import('./lib/anthropic.js');
    const spy = spyOn(anthropic.messages, 'create').mockRejectedValue(new Error('AI unavailable'));
    await sql`update workspaces set ai_credits_micro=0 where id=${ctx.wsId}`;
    const [template] = await sql`insert into email_brand_templates(workspace_id,name,header_text,footer_text,is_default)
      values (${ctx.wsId},'Manual send','Welcome','Contact us',true) returning id`;
    const [signature] = await sql`insert into email_signatures(workspace_id,user_id,name,body_text,is_default)
      values (${ctx.wsId},${admin.userId},'Manual send','Regards, Agent',true) returning id`;
    try {
      const tid = await seedTicket(`AR-${RUN}-manual`, { email: `manual-${RUN}@acme.test` });
      for (const body of ['First reply', 'Follow-up reply']) {
        const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST',
          body: JSON.stringify({ role: 'agent', body, body_html: `<p><strong>${body}</strong></p>` }) });
        expect(res.status).toBe(201);
        const result = await res.json() as any;
        expect(result.delivery.emailed).toBe(true);
        const [saved] = await sql`select body, body_html, sent_email from ticket_messages where id=${result.message.id}`;
        expect(saved.body).toBe(body);
        expect(saved.body_html).toBe(`<p><strong>${body}</strong></p>`);
        expect(saved.sent_email.text).toBe(lastBody.TextBody);
        expect(saved.sent_email.html).toBe(lastBody.HtmlBody);
        expect(saved.sent_email.subject).toBe(lastBody.Subject);
        expect(lastBody.Subject).toBe(body === 'First reply' ? 'Need help' : 'Re: Need help');
        expect(lastBody.HtmlBody).toContain(`<strong>${body}</strong>`);
        for (const text of ['Welcome', 'Contact us', 'Regards, Agent']) expect(lastBody.TextBody).toContain(text);
      }
      expect(spy).not.toHaveBeenCalled();
      expect(postmarkCalls).toBe(2);
    } finally {
      spy.mockRestore();
      await sql`delete from email_brand_templates where id=${template.id}`;
      await sql`delete from email_signatures where id=${signature.id}`;
    }
  });

  it('built-in translation sends a reply in the customer language with no AI credit and no provider call', async () => {
    const { anthropic }=await import('./lib/anthropic.js');
    const { builtinTranslate }=await import('./lib/builtin-translate.js');
    const provider=spyOn(anthropic.messages,'create').mockRejectedValue(new Error('provider must not be called'));
    const built=spyOn(builtinTranslate,'translate').mockImplementation(async (texts: string[]) => ({ texts: texts.map(t => 'ES '+t), flagged: false }));
    await sql`update workspaces set ai_credits_micro=0 where id=${ctx.wsId}`;
    try {
      const tid=await seedTicket(`AR-${RUN}-language-builtin`,{email:`language-builtin-${RUN}@acme.test`});
      const res=await as(`/api/v1/tickets/${tid}/messages`,{method:'POST',body:JSON.stringify({role:'agent',body:'Su cuenta está lista.',reply_language:'Spanish'})});
      expect(res.status).toBe(201);
      expect(provider).not.toHaveBeenCalled();
      expect(built).toHaveBeenCalled();
      expect(built.mock.calls.every(call => call[1]==='Spanish')).toBe(true);
      expect((await sql`select subject from tickets where id=${tid}`)[0].subject).toBe('ES Need help');
      const rows=await sql`select model, cost_usd_micro::int as cost from ai_usage_log where workspace_id=${ctx.wsId} and created_at > now() - interval '1 minute' and model='built-in-translate'`;
      expect(rows.length).toBeGreaterThan(0); expect(rows.every(r => r.cost===0)).toBe(true);
      expect(Number((await sql`select ai_credits_micro from workspaces where id=${ctx.wsId}`)[0].ai_credits_micro)).toBe(0);
      // A failed safety check stops delivery without calling the provider.
      built.mockImplementation(async (texts: string[]) => ({ texts: texts.map(t => 'BAD '+t), flagged: true }));
      const other=await seedTicket(`AR-${RUN}-language-flagged`,{email:`language-flagged-${RUN}@acme.test`});
      const held=await as(`/api/v1/tickets/${other}/messages`,{method:'POST',body:JSON.stringify({role:'agent',body:'Su cuenta está lista.',reply_language:'Spanish'})});
      expect(held.status).toBe(502);
      expect((await sql`select count(*)::int as n from ticket_messages where ticket_id=${other}`)[0].n).toBe(0);
      expect((await sql`select subject from tickets where id=${other}`)[0].subject).toBe('Need help');
    } finally { provider.mockRestore(); built.mockRestore(); }
  });

  it('translation failure leaves the outbound ticket unsent and unchanged', async () => {
    const { anthropic }=await import('./lib/anthropic.js');
    const spy=spyOn(anthropic.messages,'create').mockRejectedValue(new Error('Provider unavailable'));
    await sql`update workspaces set ai_credits_micro=1000000 where id=${ctx.wsId}`;
    try {
      const tid=await seedTicket(`AR-${RUN}-language-failure`,{email:`language-fail-${RUN}@acme.test`});
      const res=await as(`/api/v1/tickets/${tid}/messages`,{method:'POST',body:JSON.stringify({role:'agent',body:'Hola',reply_language:'Spanish'})});
      expect(res.status).toBe(502); expect((await res.json() as any).error).toContain('draft has been kept');
      expect(postmarkCalls).toBe(0);
      expect((await sql`select id from ticket_messages where ticket_id=${tid}`).length).toBe(0);
      expect((await sql`select subject from tickets where id=${tid}`)[0].subject).toBe('Need help');
      expect(Number((await sql`select ai_credits_micro from workspaces where id=${ctx.wsId}`)[0].ai_credits_micro)).toBe(1000000);
    } finally { spy.mockRestore(); }
  });

  it('selects a verified receiving inbox, validates its workspace and current address, and records sender fallback', async () => {
    const email=`sender-choice-${RUN}@customer.test`, domain=`inboxes-${RUN}.test`, address=`vip@${domain}`;
    const tid=await seedTicket(`AR-${RUN}-sender-choice`,{email});
    const [domainRow]=await sql`insert into workspace_email_domains(workspace_id,domain,verified_at) values (${ctx.wsId},${domain},now()) returning id`;
    const [inbox]=await sql`insert into channels(workspace_id,display_id,name,type,address) values (${ctx.wsId},${'CH-choice-'+RUN},'VIP','email',${address}) returning id`;
    const [source]=await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,external_message_id,email_metadata)
      values (${ctx.wsId},${tid},'customer','Customer','Question','<sender-choice@example.test>',${sql.json({from:email,to:[address],cc:[],received_via:address,status:'received'})}) returning id`;
    const recipients={source_message_id:source.id,to:[email],cc:[],mode:'reply',sending_channel_id:inbox.id,sending_address:address};
    const send=(selection=recipients)=>as(`/api/v1/tickets/${tid}/messages`,{method:'POST',body:JSON.stringify({role:'agent',body:'Answer',email_recipients:selection})});
    try {
      const detail=await (await as(`/api/v1/tickets/${tid}`)).json() as any;
      expect(detail.ticket.reply_recipients.default_sending_channel_id).toBe(inbox.id);
      expect(detail.ticket.reply_recipients.sending_inboxes).toContainEqual({id:inbox.id,address,name:'VIP'});
      const sent=await (await send()).json() as any;
      expect(sent.delivery.emailed).toBe(true);
      expect(lastBody.From).toContain(`<${address}>`);
      expect(lastBody.ReplyTo).toBe(address);
      expect(lastBody.Headers).toContainEqual({Name:'In-Reply-To',Value:'<sender-choice@example.test>'});
      expect(sent.message.email_metadata.from).toBe(address);
      expect(sent.message.email_metadata.reply_to).toBe(address);
      const calls=postmarkCalls;
      expect((await send({...recipients,sending_channel_id:crypto.randomUUID()})).status).toBe(409);
      expect((await send({...recipients,sending_address:'changed@example.test'})).status).toBe(409);
      const [{provision_brand: otherWs}]=await sql`select provision_brand(${'other-sender-'+RUN},${'other-sender-'+RUN}) as provision_brand`;
      try {
        const [foreign]=await sql`insert into channels(workspace_id,display_id,name,type,address) values (${otherWs},'CH-foreign','Foreign','email',${address}) returning id`;
        expect((await send({...recipients,sending_channel_id:foreign.id})).status).toBe(409);
      } finally { await sql`delete from workspaces where id=${otherWs}`; }
      await sql`update channels set status='inactive' where id=${inbox.id}`;
      expect((await send()).status).toBe(409);
      await sql`update channels set status='active' where id=${inbox.id}`;
      await sql`update channels set deleted_at=now() where id=${inbox.id}`;
      expect((await send()).status).toBe(409);
      await sql`update channels set deleted_at=null where id=${inbox.id}`;
      await sql`update workspace_email_domains set verified_at=null where id=${domainRow.id}`;
      expect((await send()).status).toBe(409);
      await sql`update workspace_email_domains set verified_at=now() where id=${domainRow.id}`;
      await sql`update workspace_email_domains set degraded_at=now() where id=${domainRow.id}`;
      expect((await send()).status).toBe(409);
      expect(postmarkCalls).toBe(calls);
      await sql`update workspace_email_domains set degraded_at=null where id=${domainRow.id}`;
      rejectedSender=address;
      const fallback=await (await send()).json() as any;
      expect(fallback.delivery.fallback_from).toBe('support@maestro.test');
      expect(lastBody.ReplyTo).toBe(address);
      expect(fallback.message.email_metadata.from).toBe('support@maestro.test');
      expect(fallback.message.email_metadata.used_fallback_from).toBe(true);
      expect(postmarkCalls).toBe(calls+2);
    } finally {
      await sql`delete from channels where id=${inbox.id}`;
      await sql`delete from workspace_email_domains where id=${domainRow.id}`;
    }
  });

  it('defaults a reply without an explicit sender to the ticket current inbox', async () => {
    const tid = await seedTicket(`AR-${RUN}-moved`, { email: `moved-${RUN}@customer.test` });
    const domain = `moved-${RUN}.test`, address = `payments@${domain}`;
    const [d] = await sql`insert into workspace_email_domains(workspace_id,domain,verified_at) values (${ctx.wsId},${domain},now()) returning id`;
    const [inbox] = await sql`insert into channels(workspace_id,display_id,name,type,address)
      values (${ctx.wsId},${'CH-moved-'+RUN},'Payments','email',${address}) returning id`;
    try {
      await sql`update tickets set channel_id=${inbox.id} where id=${tid}`;
      const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Your payment update.' }) });
      const body: any = await response.json();
      expect(response.status).toBe(201); expect(body.delivery.emailed).toBe(true);
      expect(lastBody.From).toContain(address); expect(lastBody.ReplyTo).toBe(address);
      expect(body.message.email_metadata.sending_channel_id).toBe(inbox.id);
    } finally {
      await sql`delete from channels where id=${inbox.id}`;
      await sql`delete from workspace_email_domains where id=${d.id}`;
    }
  });

  it('sends reviewed reply-all recipients, keeps CC out of customer identity, and rejects invalid or foreign sources', async () => {
    const email = `envelope-${RUN}@acme.test`, cc = `colleague-${RUN}@acme.test`;
    const tid = await seedTicket(`AR-${RUN}-envelope`, { email });
    await sql`insert into channels (workspace_id,display_id,name,type,address)
      values (${ctx.wsId},${'CH-env-'+RUN},'VIP','email','vip@acme.test')`;
    const [source] = await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,external_message_id,email_metadata)
      values (${ctx.wsId},${tid},'customer','Customer','Question','<original@example.test>',${sql.json({from:email,to:['vip@acme.test',cc],cc:[email,cc,'support@maestro.test'],status:'received',received_via:'vip@acme.test',sent_at:'2026-09-29T12:30:00Z'})}) returning id`;
    const detail = await (await as(`/api/v1/tickets/${tid}`)).json() as any;
    expect(detail.ticket.reply_recipients.to).toEqual([email]);
    expect(detail.ticket.reply_recipients.cc).toEqual([cc]);
    const recipients = {source_message_id:source.id,to:[email],mode:'reply_all',cc:[cc,cc.toUpperCase(),'vip@acme.test',email]};
    const send = (email_recipients: unknown, role='agent', ticket=tid) => as(`/api/v1/tickets/${ticket}/messages`, {method:'POST',body:JSON.stringify({role,body:'Reply',email_recipients})});
    const sent = await (await send(recipients)).json() as any;
    expect(sent.delivery.emailed).toBe(true);
    expect(lastBody.To).toBe(email);
    expect(lastBody.Cc).toBe(cc);
    expect(lastBody.Headers).toContainEqual({Name:'In-Reply-To',Value:'<original@example.test>'});
    expect(sent.message.email_metadata).toMatchObject({from:'support@maestro.test',to:[email],cc:[cc],status:'sent',delivery_state:'sent',sent_at:'2026-01-01T00:00:00Z',postmark_message_id:providerId});
    expect(sent.message.email_metadata.send_attempt_id).toBe(lastBody.Metadata.send_attempt_id);
    expect(await sql`select id from customer_contacts where workspace_id=${ctx.wsId} and value=${cc}`).toHaveLength(0);
    const other = await seedTicket(`AR-${RUN}-foreign-envelope`, {email:'elsewhere@acme.test'});
    expect((await send(recipients,'agent',other)).status).toBe(400);
    expect((await send({...recipients,cc:['bad\r\nBcc: leak@example.test']})).status).toBe(400);
    expect((await send({...recipients,to:['changed@example.test']})).status).toBe(409);
    expect((await send(recipients,'note')).status).toBe(400);
    expect(postmarkCalls).toBe(1);
    failMail=true;
    const failed = await (await send({...recipients,mode:'reply',cc:[]})).json() as any;
    expect(failed.delivery.emailed).toBe(false);
    expect(failed.message.email_metadata.status).toBe('saved');
    expect(failed.message.email_metadata.to).toEqual([email]);
    expect(failed.message.email_metadata.cc).toEqual([]);
    expect(failed.message.email_metadata.sent_at).toBeUndefined();
    const reloaded = await (await as(`/api/v1/tickets/${tid}`)).json() as any;
    expect(reloaded.ticket.messages.find((m:any)=>m.id===failed.message.id).email_metadata.status).toBe('saved');
    // The third party's erasure also reaches envelopes on this customer's ticket.
    const [third] = await sql`insert into customers(workspace_id,display_id,first_name,email) values (${ctx.wsId},${'CC-'+RUN},'Colleague',${cc}) returning id`;
    failMail=false;
    await sql`update customers set email_bounce_state='hard' where id=${third.id}`;
    const callsBeforeSuppression=postmarkCalls;
    const suppressed=await (await send(recipients)).json() as any;
    expect(suppressed.delivery.reason).toBe('email_suppressed');
    expect(postmarkCalls).toBe(callsBeforeSuppression);
    const {eraseCustomer}=await import('./lib/gdpr-erasure.js');
    await eraseCustomer({workspaceId:ctx.wsId,customerId:third.id,requestedByUserId:admin.userId});
    const [redacted]=await sql`select email_metadata from ticket_messages where id=${source.id}`;
    expect(redacted.email_metadata).toBeNull();
  });

  it('emails only customer text from a structured suggestion, without internal evidence', async () => {
    const { parseCustomerReply } = await import('./lib/customer-reply.js');
    const suggested = parseCustomerReply({
      customerReply: 'Play here: https://www.spacecasino.com/en-ca/games/netent/starburst/123',
      referenceIds: ['KB-INTERNAL-ONLY'], internalNotes: ['INTERNAL-REVIEW-MARKER'],
    }, [{ id: 'KB-INTERNAL-ONLY', title: 'Internal game directory' }]);
    const tid = await seedTicket(`AR-${RUN}-clean-suggestion`, { email: `clean-${RUN}@acme.test` });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: suggested.text, internal_review: suggested.internal }) });
    expect(res.status).toBe(201);
    expect(postmarkCalls).toBe(1);
    expect(lastBody.TextBody).toContain(suggested.text);
    expect(JSON.stringify(lastBody)).not.toContain('KB-INTERNAL-ONLY');
    expect(JSON.stringify(lastBody)).not.toContain('INTERNAL-REVIEW-MARKER');
    const [message] = await sql`select body from ticket_messages where ticket_id=${tid} and role='agent'`;
    expect(message.body).toBe(suggested.text);
    const saved = await res.json() as any;
    expect(saved.message.internal_review).toEqual(suggested.internal);
    const detail = await (await as(`/api/v1/tickets/${tid}`)).json() as any;
    expect(detail.ticket.messages[0].internal_review).toEqual(suggested.internal);
    const [{ customer_id }] = await sql`select customer_id from tickets where id=${tid}`;
    const { createMagicLink, verifyMagicLink } = await import('./lib/portal-auth.js');
    const link = await createMagicLink({ workspaceId: ctx.wsId, customerId: customer_id });
    const session = await verifyMagicLink({ workspaceId: ctx.wsId, token: link.token });
    const portal = await app.request(`/api/v1/public/ar-${RUN}/customer/tickets/AR-${RUN}-clean-suggestion`, {
      headers: { Authorization: `Bearer ${session!.sessionToken}` },
    });
    expect(portal.status).toBe(200);
    const portalText = await portal.text();
    expect(portalText).toContain(suggested.text);
    expect(portalText).not.toContain('INTERNAL-REVIEW-MARKER');
    expect(portalText).not.toContain('KB-INTERNAL-ONLY');
    expect(portalText).not.toContain('internal_review');
    expect((await app.request(`/api/v1/tickets/${tid}`, { headers: { Authorization: `Bearer ${session!.sessionToken}`, 'X-Workspace-Id': ctx.wsId } })).status).toBe(401);
    const [{ provision_brand: other }] = await sql`select provision_brand(${'review-other-'+RUN}, ${'review-other-'+RUN}) as provision_brand`;
    try {
      const [role] = await sql`select id from roles where workspace_id=${other} and is_admin=true limit 1`;
      await sql`insert into workspace_members(workspace_id,user_id,role_id,active) values (${other},${admin.userId},${role.id},true)`;
      const denied = await app.request(`/api/v1/tickets/${tid}`, { headers: { Authorization: `Bearer ${admin.token}`, 'X-Workspace-Id': other } });
      expect(denied.status).toBe(404);
    } finally { await sql`delete from workspaces where id=${other}`; }
    await sql`delete from tickets where id=${tid}`;
    expect(await sql`select message_id from reply_internal_reviews where message_id=${saved.message.id}`).toHaveLength(0);
  });

  it('rejects unsafe or oversized internal metadata before saving or emailing', async () => {
    const tid = await seedTicket(`AR-${RUN}-invalid-review`, { email: `invalid-review-${RUN}@acme.test` });
    for (const internal_review of [
      { references: [{ id: 'KB-1', title: 'Source', url: 'javascript:alert(1)' }], notes: [] },
      { references: [{ id: 'KB-1', title: 'Source', url: 'not a URL' }], notes: [] },
      { references: [], notes: ['x'.repeat(2001)] },
      { references: [], notes: [], workspace_id: ctx.wsId },
    ]) {
      const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Reply', internal_review }) });
      expect(response.status).toBe(400);
    }
    expect(postmarkCalls).toBe(0);
    expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(0);
  });

  it('preserves reference snapshots on merge and removes only the copied snapshot on unmerge', async () => {
    const source = await seedTicket(`AR-${RUN}-review-source`, { email: `review-source-${RUN}@acme.test` });
    const target = await seedTicket(`AR-${RUN}-review-target`, { email: null });
    const internal_review = { references: [{ id: 'KB-1', title: 'Original source title' }], notes: ['Agent evidence'] };
    const sent = await as(`/api/v1/tickets/${source}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Answer', internal_review }) });
    const { message } = await sent.json() as any;
    expect((await as(`/api/v1/tickets/${source}/merge`, { method: 'POST', body: JSON.stringify({ into_id: target }) })).status).toBe(200);
    const detail = await (await as(`/api/v1/tickets/${target}`)).json() as any;
    const copy = detail.ticket.messages.find((m: any) => m.role === 'agent');
    expect(copy.internal_review).toEqual(internal_review);
    expect(copy.id).not.toBe(message.id);
    expect((await as(`/api/v1/tickets/${source}/unmerge`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect(await sql`select message_id from reply_internal_reviews where message_id=${copy.id}`).toHaveLength(0);
    expect(await sql`select message_id from reply_internal_reviews where message_id=${message.id}`).toHaveLength(1);
  });

  const patchTicket = (tid: string, body: unknown) => as(`/api/v1/tickets/${tid}`, { method: 'PATCH', body: JSON.stringify(body) });
  const requestSurvey = (tid: string) => as(`/api/v1/tickets/${tid}/csat`, { method: 'POST', body: '{}' });

  const closeTicket = (tid: string, body: unknown) => as(`/api/v1/tickets/${tid}/close`, { method: 'POST', body: JSON.stringify(body) });

  it('uses the public ticket inbox for agent replies, AI replies and surveys while preserving threading', async () => {
    const tid = await seedTicket(`AR-${RUN}-public-inbox`, { email: `public-${RUN}@acme.test` });
    const [channel] = await sql`insert into channels (workspace_id, display_id, name, type, address)
      values (${ctx.wsId}, ${'CH-public-' + RUN}, 'Complaints', 'email', 'complaints@acme.test') returning id`;
    await sql`update tickets set channel_id = ${channel.id} where id = ${tid}`;
    const inboundId = `<public-${RUN}@customer.test>`;
    await sql`insert into ticket_messages (workspace_id, ticket_id, role, author_label, body, external_message_id)
      values (${ctx.wsId}, ${tid}, 'customer', 'Customer', 'Question', ${inboundId})`;
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Answer' }) });
    expect(res.status).toBe(201);
    expect((await res.json() as any).delivery.emailed).toBe(true);
    expect(lastBody.ReplyTo).toBe('complaints@acme.test');
    expect(lastBody.Headers).toContainEqual({ Name: 'In-Reply-To', Value: inboundId });

    const { postAutoReply } = await import('./lib/auto-reply.js');
    const auto = await postAutoReply({ workspaceId: ctx.wsId, ticketId: tid, draftReply: 'Automatic answer', confidence: 1, model: 'test', workspaceName: 'Test' });
    expect(auto.posted).toBe(true);
    if (!auto.posted) throw new Error('Expected the automatic reply to send');
    const [autoSaved] = await sql`select body,sent_email,email_metadata from ticket_messages where id=${auto.message_id}`;
    expect(autoSaved.body).toBe('Automatic answer');
    expect(autoSaved.sent_email.html).toBe(lastBody.HtmlBody ?? null);
    expect(autoSaved.sent_email.text).toBe(lastBody.TextBody);
    expect(autoSaved.email_metadata.status).toBe('sent');
    expect(autoSaved.email_metadata.from).toBeTruthy();
    expect(lastBody.ReplyTo).toBe('complaints@acme.test');
    expect(lastBody.Headers).toContainEqual({ Name: 'In-Reply-To', Value: inboundId });

    const { sendCsatSurvey } = await import('./lib/csat-survey.js');
    await sql`update tickets set status_key = 'resolved', resolved_at = now() where id = ${tid}`;
    expect((await sendCsatSurvey({ workspaceId: ctx.wsId, ticketId: tid })).sent).toBe(true);
    expect(lastBody.ReplyTo).toBe('complaints@acme.test');
    expect(postmarkCalls).toBe(3);
  });

  it('falls back within the brand for missing, inactive, deleted, non-email or invalid inboxes', async () => {
    const { resolveTicketReplyTo } = await import('./lib/ticket-reply-to.js');
    const { env } = await import('./lib/env.js');
    const tid = await seedTicket(`AR-${RUN}-reply-fallback`, { email: `fallback-${RUN}@acme.test` });
    expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(env.POSTMARK_INBOUND_REPLY_ADDRESS || null);
    const domain = `reply-${RUN}.test`;
    await sql`insert into workspace_email_domains (workspace_id, domain, verified_at) values (${ctx.wsId}, ${domain}, now())`;
    try {
      // A verified sending domain without an inbound channel is insufficient.
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(env.POSTMARK_INBOUND_REPLY_ADDRESS || null);
      const [support] = await sql`insert into channels (workspace_id, display_id, name, type, address)
        values (${ctx.wsId}, ${'CH-support-' + RUN}, 'Support', 'email', ${`support@${domain}`}) returning id`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(`support@${domain}`);
      const [channel] = await sql`insert into channels (workspace_id, display_id, name, type, address)
        values (${ctx.wsId}, ${'CH-fallback-' + RUN}, 'Inbox', 'email', 'inbox@acme.test') returning id`;
      await sql`update tickets set channel_id = ${channel.id} where id = ${tid}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe('inbox@acme.test');
      await sql`update channels set status = 'inactive' where id = ${channel.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(`support@${domain}`);
      await sql`update channels set status = 'active', deleted_at = now() where id = ${channel.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(`support@${domain}`);
      await sql`update channels set deleted_at = null, type = 'chat' where id = ${channel.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(`support@${domain}`);
      await sql`update channels set type = 'email', address = ${'inbox@acme.test\r\nBcc: other@acme.test'} where id = ${channel.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(`support@${domain}`);
      await sql`update channels set address = '' where id = ${channel.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(`support@${domain}`);
      const sent = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Fallback answer' }) });
      expect((await sent.json() as any).delivery.emailed).toBe(true);
      expect(lastBody.ReplyTo).toBe(`support@${domain}`);
      await sql`update channels set status = 'inactive' where id = ${support.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(env.POSTMARK_INBOUND_REPLY_ADDRESS || null);
      await sql`update channels set status = 'active', deleted_at = now() where id = ${support.id}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(env.POSTMARK_INBOUND_REPLY_ADDRESS || null);
      await sql`update tickets set deleted_at = now() where id = ${tid}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBeNull();
    } finally {
      await sql`delete from workspace_email_domains where workspace_id = ${ctx.wsId} and domain = ${domain}`;
    }
  });

  it('never uses another workspace ticket or channel as Reply-To', async () => {
    const { resolveTicketReplyTo } = await import('./lib/ticket-reply-to.js');
    const { env } = await import('./lib/env.js');
    const tid = await seedTicket(`AR-${RUN}-reply-isolation`, { email: `isolation-${RUN}@acme.test` });
    const [{ provision_brand: otherId }] = await sql`select provision_brand(${'reply-other-' + RUN}, 'Other')`;
    try {
      const [channel] = await sql`insert into channels (workspace_id, display_id, name, type, address)
        values (${otherId}, ${'CH-other-' + RUN}, 'Private inbox', 'email', 'private@other.test') returning id`;
      await sql`update tickets set channel_id = ${channel.id} where id = ${tid}`;
      expect(await resolveTicketReplyTo(ctx.wsId, tid)).toBe(env.POSTMARK_INBOUND_REPLY_ADDRESS || null);
      expect(await resolveTicketReplyTo(otherId, tid)).toBeNull();
      expect(await resolveTicketReplyTo(ctx.wsId, crypto.randomUUID())).toBeNull();
    } finally {
      await sql`update tickets set channel_id = null where id = ${tid}`;
      await sql`delete from workspaces where id = ${otherId}`;
    }
  });

  it('publishes closure through shared realtime middleware and enqueues one subscribed webhook', async () => {
    const tid = await seedTicket(`AR-${RUN}-close-events`, { email: null });
    const pubby = await import('./lib/pubby.js');
    const publish = spyOn(pubby, 'publishTicketChanged').mockResolvedValue(undefined);
    const [hook] = await sql`insert into workspace_webhooks (workspace_id, name, url, secret, events, active)
      values (${ctx.wsId}, 'Closure test', 'https://example.com/hook', 'test-secret', array['ticket.closed'], true) returning id`;
    try {
      // Exercise the subscription API as well as the dispatcher, without an outbound HTTP request.
      const configured = await as(`/api/v1/integrations/webhooks/${hook.id}`, {
        method: 'PATCH', body: JSON.stringify({ events: ['ticket.closed'] }),
      });
      expect(configured.status).toBe(200);
      expect((await closeTicket(tid, { reason: 'abuse', note: 'Private closure detail' })).status).toBe(200);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith(ctx.wsId, tid);
      expect((await closeTicket(tid, { reason: 'abuse' })).status).toBe(200);
      const deliveries = await sql`select event, payload from webhook_deliveries where webhook_id = ${hook.id}`;
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].event).toBe('ticket.closed');
      expect(deliveries[0].payload.ticket.status).toBe('closed');
      expect(JSON.stringify(deliveries[0].payload)).not.toContain('Private closure detail');
      expect((await closeTicket(crypto.randomUUID(), { reason: 'other' })).status).toBe(404);
      expect(publish).toHaveBeenCalledTimes(2); // successful requests only, once per request
    } finally {
      publish.mockRestore();
      await sql`delete from workspace_webhooks where id = ${hook.id}`;
    }
  });

  it('reopens a closed portal ticket while preserving closure history privately', async () => {
    const display = `AR-${RUN}-close-portal`;
    const tid = await seedTicket(display, { email: `portal-${RUN}@acme.test` });
    const [ticket] = await sql`select customer_id from tickets where id = ${tid}`;
    const portal = await import('./lib/portal-auth.js');
    const { token } = await portal.createMagicLink({ workspaceId: ctx.wsId, customerId: ticket.customer_id });
    const session = await portal.verifyMagicLink({ workspaceId: ctx.wsId, token });
    if (!session) throw new Error('Portal session fixture failed');
    await sql`insert into ticket_messages (workspace_id, ticket_id, role, author_label, body)
      values (${ctx.wsId}, ${tid}, 'customer', 'Customer', 'Public question')`;
    await closeTicket(tid, { reason: 'duplicate', note: 'Internal assessment must remain private' });
    const [closed] = await sql`select closed_at from tickets where id = ${tid}`;
    const path = `/api/v1/public/ar-${RUN}/customer/tickets/${display}`;
    const headers = { Authorization: `Bearer ${session.sessionToken}`, 'Content-Type': 'application/json' };
    const response = await app.request(path, { headers });
    expect(response.status).toBe(200);
    const data: any = await response.json();
    expect(data.ticket.status_key).toBe('closed');
    expect(data.ticket.messages).toHaveLength(1);
    expect(data.ticket.messages[0].body).toBe('Public question');
    expect(JSON.stringify(data)).not.toContain('Internal assessment');
    expect(data.ticket).not.toHaveProperty('closure_note');
    const reply = await app.request(`${path}/messages`, { method: 'POST', headers, body: JSON.stringify({ body: 'Customer follow-up' }) });
    expect(reply.status).toBe(201);
    const [after] = await sql`select status_key, closure_reason, closure_note, closed_at, closed_by_user_id from tickets where id = ${tid}`;
    expect(after.status_key).toBe('open');
    expect(after.closure_note).toBeNull();
    expect(after.closure_reason).toBeNull();
    expect(after.closed_at).toBeNull();
    expect(after.closed_by_user_id).toBeNull();
    const [note] = await sql`select body from ticket_messages where ticket_id = ${tid} and role = 'note'`;
    expect(note.body).toContain('Internal assessment must remain private');
    expect(note.body).toContain('Reason: Duplicate');
    expect(note.body).toContain(admin.userId);
    expect(note.body).toContain('Reply Agent');
    expect(note.body).toContain(new Date(closed.closed_at).toISOString());
    const visible: any = await (await app.request(path, { headers })).json();
    expect(visible.ticket.status_key).toBe('open');
    expect(JSON.stringify(visible)).not.toContain('Internal assessment');
    expect(visible.ticket.messages).toHaveLength(2);
    expect(postmarkCalls).toBe(0);
  });

  it('archives each closure once across concurrent replies and rolls back failed reopening', async () => {
    const { reopenOnCustomerReply } = await import('./lib/reopen-customer-reply.js');
    const tid = await seedTicket(`AR-${RUN}-audit-reopen`, { email: null });
    await closeTicket(tid, { reason: 'other', note: 'First closure' });
    // A wrong workspace cannot read or change the closure.
    await sql.begin(tx => reopenOnCustomerReply(tx, crypto.randomUUID(), tid));
    const [before] = await sql`select status_key from tickets where id = ${tid}`;
    expect(before.status_key).toBe('closed');
    await Promise.all([
      sql.begin(tx => reopenOnCustomerReply(tx, ctx.wsId, tid)),
      sql.begin(tx => reopenOnCustomerReply(tx, ctx.wsId, tid)),
    ]);
    let notes = await sql`select body from ticket_messages where ticket_id = ${tid} and role = 'note'`;
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toContain('First closure');
    await closeTicket(tid, { reason: 'abuse', note: 'Second closure' });
    await expect(sql.begin(async tx => {
      await reopenOnCustomerReply(tx, ctx.wsId, tid);
      throw new Error('Simulated reply persistence failure');
    })).rejects.toThrow('Simulated reply persistence failure');
    const [held] = await sql`select status_key, closure_note from tickets where id = ${tid}`;
    expect(held.status_key).toBe('closed');
    expect(held.closure_note).toBe('Second closure');
    notes = await sql`select body from ticket_messages where ticket_id = ${tid} and role = 'note'`;
    expect(notes).toHaveLength(1);
    await sql.begin(tx => reopenOnCustomerReply(tx, ctx.wsId, tid));
    notes = await sql`select body from ticket_messages where ticket_id = ${tid} and role = 'note' order by created_at`;
    expect(notes).toHaveLength(2);
    expect(notes[1].body).toContain('Second closure');
    expect(notes[1].body).toContain('Reason: Abuse');
    expect(postmarkCalls).toBe(0);
  });

  it('portal customer replies reopen pending/resolved/closed tickets and preserve other statuses and assignment', async () => {
    const display = `AR-${RUN}-portal-status`;
    const tid = await seedTicket(display, { email: `portal-status-${RUN}@acme.test` });
    const [ticket] = await sql`select customer_id from tickets where id = ${tid}`;
    const portal = await import('./lib/portal-auth.js');
    const { token } = await portal.createMagicLink({ workspaceId: ctx.wsId, customerId: ticket.customer_id });
    const session = await portal.verifyMagicLink({ workspaceId: ctx.wsId, token });
    if (!session) throw new Error('Portal session fixture failed');
    const headers = { Authorization: `Bearer ${session.sessionToken}`, 'Content-Type': 'application/json' };
    for (const status of ['pending', 'resolved', 'open', 'escalated', 'gdpr', 'closed']) {
      await sql`update tickets set status_key = ${status}, priority_key = 'high', assigned_user_id = ${admin.userId},
        closure_reason = case when ${status} = 'closed' then 'duplicate' else null end,
        closed_at = case when ${status} = 'closed' then now() else null end,
        resolved_at = case when ${status} = 'resolved' then now() else null end where id = ${tid}`;
      const res = await app.request(`/api/v1/public/ar-${RUN}/customer/tickets/${display}/messages`,
        { method: 'POST', headers, body: JSON.stringify({ body: `Follow-up for ${status}` }) });
      expect(res.status).toBe(201);
      const [after] = await sql`select status_key, resolved_at, priority_key, assigned_user_id from tickets where id = ${tid}`;
      expect(after.status_key).toBe(['pending', 'resolved', 'closed'].includes(status) ? 'open' : status);
      expect(after.resolved_at).toBeNull();
      expect(after.priority_key).toBe('high');
      expect(after.assigned_user_id).toBe(admin.userId);
    }
    expect(postmarkCalls).toBe(0);
  });

  it('closes without email, records the agent and reason, and blocks every survey path', async () => {
    const tid = await seedTicket(`AR-${RUN}-close`, { email: `close-${RUN}@acme.test` });
    await sql`update tickets set snoozed_until = now() + interval '1 day', sla_state = 'breach' where id = ${tid}`;
    const res = await closeTicket(tid, { reason: 'spam', note: 'Unsolicited advert' });
    expect(res.status).toBe(200);
    const [ticket] = await sql`select * from tickets where id = ${tid}`;
    expect(ticket.status_key).toBe('closed');
    expect(ticket.closure_reason).toBe('spam');
    expect(ticket.closed_by_user_id).toBe(admin.userId);
    expect(ticket.closed_at).toBeTruthy();
    expect(ticket.resolved_at).toBeNull();
    expect(ticket.snoozed_until).toBeNull();
    expect(ticket.sla_state).toBe('ok');
    const [audit] = await sql`select * from ticket_messages where ticket_id = ${tid} and role = 'system'`;
    expect(audit.author_user_id).toBe(admin.userId);
    expect(audit.body).toContain('Unsolicited advert');
    expect((await requestSurvey(tid)).status).toBe(409);
    const { sendCsatSurvey } = await import('./lib/csat-survey.js');
    expect(await sendCsatSurvey({ workspaceId: ctx.wsId, ticketId: tid })).toEqual({ sent: false, reason: 'not_resolved' });
    expect(postmarkCalls).toBe(0);
    expect((await patchTicket(tid, { status_key: 'resolved' })).status).toBe(409);
    const { postAutoReply } = await import('./lib/auto-reply.js');
    expect(await postAutoReply({ workspaceId: ctx.wsId, ticketId: tid, draftReply: 'Answer', confidence: 1, model: 'test', workspaceName: 'Test' }))
      .toEqual({ posted: false, reason: 'ticket_closed' });
    const { exportCustomer } = await import('./lib/gdpr-export.js');
    const exported = await exportCustomer({ workspaceId: ctx.wsId, customerId: ticket.customer_id });
    expect(exported?.tickets.find(t => t.display_id === `AR-${RUN}-close`)?.closure_note).toBe('Unsolicited advert');
    expect((await closeTicket(tid, { reason: 'abuse' })).status).toBe(200);
    const [{ count }] = await sql`select count(*)::int as count from ticket_messages where ticket_id = ${tid}`;
    expect(count).toBe(1);
    const report: any = await (await as('/api/v1/reports/sla-breaches?days=7')).json();
    expect(report.tickets.some((t: any) => t.id === tid)).toBe(false);
    expect((await patchTicket(tid, { status_key: 'open' })).status).toBe(200);
    const [reopened] = await sql`select * from tickets where id = ${tid}`;
    expect(reopened.closed_at).toBeNull();
    expect(reopened.closure_reason).toBeNull();
    // Reopening a ticket does not clear the contact's spam preference.
    expect((await as(`/api/v1/customers/${ticket.customer_id}/spam`, { method: 'DELETE' })).status).toBe(200);
    // After explicitly unmarking the contact, normal resolution sends its survey again.
    expect((await patchTicket(tid, { status_key: 'resolved' })).status).toBe(200);
    expect(postmarkCalls).toBe(1);
  });

  it('requires a valid reason and rejects status-only closure without changing the ticket', async () => {
    const tid = await seedTicket(`AR-${RUN}-close-invalid`, { email: null });
    for (const body of [{}, { reason: 'invented' }, { reason: 'spam', note: 'x'.repeat(4001) }]) {
      expect((await closeTicket(tid, body)).status).toBe(400);
    }
    expect((await patchTicket(tid, { status_key: 'closed' })).status).toBe(400);
    const [t] = await sql`select status_key from tickets where id = ${tid}`;
    expect(t.status_key).toBe('open');
    expect(postmarkCalls).toBe(0);
  });

  it('does not close while a survey owns the ticket, or expose another workspace ticket', async () => {
    const tid = await seedTicket(`AR-${RUN}-close-sending`, { email: null });
    await sql`update tickets set csat_send_claim = ${crypto.randomUUID()}, csat_send_started_at = now() where id = ${tid}`;
    expect((await closeTicket(tid, { reason: 'duplicate' })).status).toBe(409);
    await sql`update tickets set csat_send_started_at = now() - interval '11 minutes' where id = ${tid}`;
    expect((await closeTicket(tid, { reason: 'duplicate' })).status).toBe(200);
    expect(postmarkCalls).toBe(0);
    await patchTicket(tid, { status_key: 'open' });
    const [{ provision_brand: otherId }] = await sql`select provision_brand(${'close-other-' + RUN}, 'Other')`;
    try {
      await sql`update tickets set workspace_id = ${otherId} where id = ${tid}`;
      expect((await closeTicket(tid, { reason: 'other' })).status).toBe(404);
    } finally {
      await sql`update tickets set workspace_id = ${ctx.wsId} where id = ${tid}`;
      await sql`delete from workspaces where id = ${otherId}`;
    }
  });

  it('resolving with an old browser stamp really sends once and returns the server timestamp', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-resolve`, { email: `survey-${RUN}@acme.test` });
    const res = await patchTicket(tid, { status_key: 'resolved', csat_requested_at: '2000-01-01' });
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(data.survey).toEqual({ sent: true });
    expect(data.ticket.csat_requested_at).not.toContain('2000-01-01');
    expect(lastBody.To).toBe(`survey-${RUN}@acme.test`);
    expect(lastBody.Subject).toContain(`AR-${RUN}-csat-resolve`);
    const [row] = await sql`select csat_token, csat_requested_at from tickets where id = ${tid}`;
    expect(row.csat_token).toBeTruthy();
    expect(row.csat_requested_at).toBeTruthy();
    expect((await (await requestSurvey(tid)).json() as any).survey).toEqual({ sent: false, reason: 'already_requested' });
    await patchTicket(tid, { status_key: 'open' });
    await patchTicket(tid, { status_key: 'resolved' });
    expect(postmarkCalls).toBe(1);
    expect((await patchTicket(tid, { csat_requested_at: null })).status).toBe(400);
  });

  it('leaves failed sends retryable and the manual endpoint sends real mail', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-retry`, { email: `retry-${RUN}@acme.test` });
    failMail = true;
    const failed: any = await (await patchTicket(tid, { status_key: 'resolved' })).json();
    expect(failed.survey).toEqual({ sent: false, reason: 'send_failed' });
    expect(failed.ticket.csat_requested_at).toBeNull();
    const [before] = await sql`select csat_send_claim from tickets where id = ${tid}`;
    expect(before.csat_send_claim).toBeNull();
    failMail = false;
    const sent: any = await (await requestSurvey(tid)).json();
    expect(sent.survey).toEqual({ sent: true });
    expect(sent.ticket.csat_requested_at).toBeTruthy();
    expect(sent.survey.token).toBeUndefined();
  });

  it('serializes simultaneous manual and automatic requests across the database claim', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-race`, { email: `race-${RUN}@acme.test` });
    let release!: () => void;
    mailGate = new Promise<void>(r => { release = r; });
    const pending = patchTicket(tid, { status_key: 'resolved' });
    try {
      for (let n = 0; n < 100 && postmarkCalls === 0; n++) await new Promise(r => setTimeout(r, 10));
      expect(postmarkCalls).toBe(1);
      const duplicate: any = await (await requestSurvey(tid)).json();
      expect(duplicate.survey).toEqual({ sent: false, reason: 'in_progress' });
      expect(duplicate.ticket.csat_requested_at).toBeNull();
      expect((await closeTicket(tid, { reason: 'duplicate' })).status).toBe(409);
    } finally { release(); }
    expect((await (await pending).json() as any).survey).toEqual({ sent: true });
    expect(postmarkCalls).toBe(1);
    expect((await closeTicket(tid, { reason: 'duplicate' })).status).toBe(200);
  });

  it('retries a legacy false stamp and an expired claim without resending rated tickets', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-legacy`, { email: `legacy-${RUN}@acme.test` });
    await sql`update tickets set status_key = 'resolved', csat_requested_at = now(),
      csat_send_claim = ${crypto.randomUUID()}, csat_send_started_at = now() - interval '11 minutes' where id = ${tid}`;
    expect((await (await requestSurvey(tid)).json() as any).survey).toEqual({ sent: true });
    await sql`update tickets set csat_token = null, csat_submitted_at = now(), csat_score = 4 where id = ${tid}`;
    expect((await (await requestSurvey(tid)).json() as any).survey).toEqual({ sent: false, reason: 'already_rated' });
    expect(postmarkCalls).toBe(1);
  });

  it('preserves accepted delivery when releasing the claim fails', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-release`, { email: `release-${RUN}@acme.test` });
    const fn = `csat_release_test_${RUN}`;
    // Test-only trigger, targeted at this fixture; a real SQL failure exercises
    // the finally path without mocking away the successful send and stamp.
    await sql.unsafe(`create function ${fn}() returns trigger language plpgsql as $$
      begin if new.id = '${tid}' and old.csat_send_claim is not null and new.csat_send_claim is null
        then raise exception 'test release failure' using errcode = '23514'; end if; return new; end $$;
      create trigger ${fn} before update on tickets for each row execute function ${fn}()`);
    try {
      const r: any = await (await patchTicket(tid, { status_key: 'resolved' })).json();
      expect(r.survey).toEqual({ sent: true });
      expect(r.ticket.csat_requested_at).toBeTruthy();
      const [row] = await sql`select csat_token, csat_send_claim from tickets where id = ${tid}`;
      expect(row.csat_token).toBeTruthy();
      expect(row.csat_send_claim).toBeTruthy();
      expect(postmarkCalls).toBe(1);
    } finally {
      await sql.unsafe(`drop trigger ${fn} on tickets; drop function ${fn}()`);
    }
  });

  it('does not report a confirmed survey if a newer claim replaced the sender', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-lost-claim`, { email: `lost-${RUN}@acme.test` });
    let release!: () => void;
    mailGate = new Promise<void>(r => { release = r; });
    const pending = patchTicket(tid, { status_key: 'resolved' });
    const replacement = crypto.randomUUID();
    try {
      for (let n = 0; n < 100 && postmarkCalls === 0; n++) await new Promise(r => setTimeout(r, 10));
      expect(postmarkCalls).toBe(1);
      await sql`update tickets set csat_send_claim = ${replacement} where id = ${tid}`;
    } finally { release(); }
    const r: any = await (await pending).json();
    expect(r.survey).toEqual({ sent: false, reason: 'send_failed' });
    expect(r.ticket.csat_requested_at).toBeNull();
    const [row] = await sql`select csat_send_claim from tickets where id = ${tid}`;
    expect(row.csat_send_claim).toBe(replacement);
  });

  it('does not claim delivery for opt-outs, suppressed or missing addresses', async () => {
    for (const kind of ['no_email', 'no_consent', 'email_suppressed']) {
      const tid = await seedTicket(`AR-${RUN}-${kind}`, { email: kind === 'no_email' ? null : `${kind}-${RUN}@acme.test`, bounce: kind === 'email_suppressed' ? 'hard' : 'none' });
      if (kind === 'no_consent') await sql`update customers set consent = false where id = (select customer_id from tickets where id = ${tid})`;
      const r: any = await (await patchTicket(tid, { status_key: 'resolved' })).json();
      expect(r.survey).toEqual({ sent: false, reason: kind });
      expect(r.ticket.csat_requested_at).toBeNull();
    }
    expect(postmarkCalls).toBe(0);
  });

  it('requires authentication, a visible resolved ticket and rejects deleted tickets', async () => {
    const tid = await seedTicket(`AR-${RUN}-csat-auth`, { email: `auth-${RUN}@acme.test` });
    expect((await app.request(`/api/v1/tickets/${tid}/csat`, { method: 'POST' })).status).toBe(401);
    expect((await requestSurvey(tid)).status).toBe(409);
    expect((await requestSurvey(crypto.randomUUID())).status).toBe(404);
    expect((await requestSurvey('bad-id')).status).toBe(404);
    const [{ provision_brand: otherId }] = await sql`select provision_brand(${'csat-other-' + RUN}, ${'csat-other-' + RUN})`;
    try {
      await sql`update tickets set workspace_id = ${otherId}, status_key = 'resolved' where id = ${tid}`;
      expect((await requestSurvey(tid)).status).toBe(404);
    } finally {
      await sql`update tickets set workspace_id = ${ctx.wsId} where id = ${tid}`;
      await sql`delete from workspaces where id = ${otherId}`;
    }
    await sql`update tickets set deleted_at = now() where id = ${tid}`;
    expect((await requestSurvey(tid)).status).toBe(404);
    expect(postmarkCalls).toBe(0);
  });

  async function contactTicket(label: string, primaryBounce = 'none') {
    const primary = `${label}-primary-${RUN}@acme.test`;
    const secondary = `${label}-secondary-${RUN}@acme.test`;
    const tid = await seedTicket(`AR-${RUN}-${label}`, { email: primary, bounce: primaryBounce });
    const [ticket] = await sql`select customer_id from tickets where id = ${tid}`;
    const res = await as(`/api/v1/customers/${ticket.customer_id}/contacts`, {
      method: 'POST', body: JSON.stringify({ kind: 'email', value: secondary }),
    });
    expect(res.status).toBe(201);
    await sql`update tickets set last_inbound_email = ${secondary.toUpperCase()} where id = ${tid}`;
    return { tid, cid: ticket.customer_id as string, primary, secondary };
  }

  async function reply(tid: string) {
    const res = await as(`/api/v1/tickets/${tid}/messages`, {
      method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Address test' }),
    });
    expect(res.status).toBe(201);
    return await res.json() as { delivery: { emailed: boolean; reason: string } };
  }

  it('sends a rich reply to the live thread address even when the primary is hard-bounced', async () => {
    const { tid, secondary } = await contactTicket('thread', 'hard');
    const res = await as(`/api/v1/tickets/${tid}/messages`, {
      method: 'POST', body: JSON.stringify({ role: 'agent', body_html: '<p>Hello <b>again</b></p>' }),
    });
    expect(res.status).toBe(201);
    expect(lastBody.To).toBe(secondary);
    expect(lastBody.HtmlBody).toContain('<b>again</b>');
  });

  it('holds hard/spam thread addresses without redirecting to a healthy primary; soft bounces send', async () => {
    const { tid, cid, secondary } = await contactTicket('suppressed');
    for (const state of ['hard', 'spam', 'soft']) {
      await sql`update customer_contacts set bounce_state = ${state}
        where workspace_id = ${ctx.wsId} and customer_id = ${cid} and value = ${secondary}`;
      const { delivery } = await reply(tid);
      expect(delivery.reason).toBe(state === 'soft' ? 'sent' : 'email_suppressed');
      expect(delivery.emailed).toBe(state === 'soft');
    }
    expect(postmarkCalls).toBe(1);
    expect(lastBody.To).toBe(secondary);
  });

  it('falls back after removal even if another customer now owns the old thread address', async () => {
    const { tid, cid, primary, secondary } = await contactTicket('removed');
    const [contact] = await sql`select id from customer_contacts where customer_id = ${cid} and value = ${secondary}`;
    const removed = await as(`/api/v1/customers/${cid}/contacts/${contact.id}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    await seedTicket(`AR-${RUN}-new-owner`, { email: secondary });
    const { delivery } = await reply(tid);
    expect(delivery.emailed).toBe(true);
    expect(lastBody.To).toBe(primary);
  });

  it('AI replies and surveys use the same thread address and suppression policy', async () => {
    const { postAutoReply } = await import('./lib/auto-reply.js');
    const { sendCsatSurvey } = await import('./lib/csat-survey.js');
    const { tid, cid, secondary } = await contactTicket('automatic', 'hard');
    const auto = await postAutoReply({ workspaceId: ctx.wsId, ticketId: tid, draftReply: 'Answer', confidence: 1, model: 'test', workspaceName: 'Test' });
    expect(auto.posted).toBe(true);
    expect(lastBody.To).toBe(secondary);
    await sql`update tickets set status_key = 'resolved', resolved_at = now() where id = ${tid}`;
    const survey = await sendCsatSurvey({ workspaceId: ctx.wsId, ticketId: tid });
    expect(survey.sent).toBe(true);
    expect(lastBody.To).toBe(secondary);

    await sql`delete from events where workspace_id = ${ctx.wsId} and entity_id = ${tid} and kind = 'auto_reply'`;
    await sql`update tickets set csat_requested_at = null where id = ${tid}`;
    await sql`update customer_contacts set bounce_state = 'hard' where customer_id = ${cid} and value = ${secondary}`;
    const heldAuto = await postAutoReply({ workspaceId: ctx.wsId, ticketId: tid, draftReply: 'Answer', confidence: 1, model: 'test', workspaceName: 'Test' });
    expect(heldAuto).toEqual({ posted: false, reason: 'email_suppressed' });
    expect(await sendCsatSurvey({ workspaceId: ctx.wsId, ticketId: tid })).toEqual({ sent: false, reason: 'email_suppressed' });
    expect(postmarkCalls).toBe(2);
  });

  it('retains address routing across merge and unmerge, and exports then erases the stored address', async () => {
    const { tid, cid, secondary } = await contactTicket('merge-routing');
    const survivorTid = await seedTicket(`AR-${RUN}-survivor-routing`, { email: `survivor-${RUN}@acme.test` });
    const [survivor] = await sql`select customer_id from tickets where id = ${survivorTid}`;
    const merged = await as(`/api/v1/customers/${cid}/merge`, {
      method: 'POST', body: JSON.stringify({ into_id: survivor.customer_id }),
    });
    expect(merged.status).toBe(200);
    expect((await reply(tid)).delivery.emailed).toBe(true);
    expect(lastBody.To).toBe(secondary);
    const unmerged = await as(`/api/v1/customers/${cid}/unmerge`, { method: 'POST' });
    expect(unmerged.status).toBe(200);
    expect((await reply(tid)).delivery.emailed).toBe(true);
    expect(lastBody.To).toBe(secondary);
    const { exportCustomer } = await import('./lib/gdpr-export.js');
    const exported = await exportCustomer({ workspaceId: ctx.wsId, customerId: cid });
    expect(exported?.tickets.find((t) => t.display_id === `AR-${RUN}-merge-routing`)?.last_inbound_email?.toString().toLowerCase()).toBe(secondary);
    const { eraseCustomer } = await import('./lib/gdpr-erasure.js');
    const erased = await eraseCustomer({ workspaceId: ctx.wsId, customerId: cid, requestedByUserId: admin.userId });
    expect(erased?.fieldsErased).toContain('tickets.last_inbound_email');
    const [row] = await sql`select last_inbound_email from tickets where id = ${tid}`;
    expect(row.last_inbound_email).toBeNull();
    const calls = postmarkCalls;
    const blocked = await as(`/api/v1/tickets/${tid}/messages`, {
      method: 'POST', body: JSON.stringify({ role: 'agent', body: 'Address test' }),
    });
    expect(blocked.status).toBe(422);
    expect(postmarkCalls).toBe(calls);
  });

  it('sends a plain-text-only reply with no HTML part when the workspace has nothing to brand', async () => {
    const tid = await seedTicket(`AR-${RUN}-html0`, { email: `cust-h0-${RUN}@acme.test` });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'plain words' }) });
    expect(res.status).toBe(201);
    expect(lastBody.TextBody).toContain('plain words');
    expect(lastBody.HtmlBody).toBeUndefined();      // unchanged pre-rich behaviour
    expect(lastBody.Attachments).toBeUndefined();
  });

  it('sends a rich-text reply as HTML, derives the text part, and sanitises the agent’s markup', async () => {
    const tid = await seedTicket(`AR-${RUN}-html1`, { email: `cust-h1-${RUN}@acme.test` });
    const res = await as(`/api/v1/tickets/${tid}/messages`, {
      method: 'POST',
      // No `body` at all: the text part must be derived from the HTML. The
      // <script> and the onclick are the agent-side XSS guard.
      body: JSON.stringify({ role: 'agent', body_html: '<p>Hello <b>Nina</b></p><p>See <a href="https://ok.test">this link</a></p><script>alert(1)</script><div onclick="x()">click</div>' }),
    });
    expect(res.status).toBe(201);
    const { message, delivery } = await res.json() as any;
    expect(delivery.emailed).toBe(true);
    // HTML part goes out with the formatting, without the script/handler.
    expect(lastBody.HtmlBody).toContain('<b>Nina</b>');
    expect(lastBody.HtmlBody).not.toContain('<script');
    expect(lastBody.HtmlBody).not.toMatch(/onclick/i);
    // Every link is forced to open in a new tab with no opener.
    expect(lastBody.HtmlBody).toContain('rel="noopener noreferrer"');
    // Text part derived for plain-text clients: readable, links preserved.
    expect(lastBody.TextBody).toContain('Hello Nina');
    expect(lastBody.TextBody).toContain('https://ok.test');
    expect(lastBody.TextBody).not.toContain('<p>');
    // Stored the same way.
    const [row] = await sql<{ body: string; body_html: string | null }[]>`
      select body, body_html from ticket_messages where id = ${message.id}`;
    expect(row.body_html).toContain('<b>Nina</b>');
    expect(row.body_html).not.toContain('<script');
    expect(row.body).toContain('Hello Nina');
  });

  it('emails attachments, tagging a pasted image as an inline cid part', async () => {
    const tid = await seedTicket(`AR-${RUN}-att`, { email: `cust-att-${RUN}@acme.test` });
    // A file uploaded earlier (unclaimed) plus an image pasted into the editor.
    const [att] = await sql<{ id: string }[]>`
      insert into ticket_attachments (workspace_id, ticket_id, filename, size_bytes, storage_key, mime_type, disposition)
      values (${ctx.wsId}, ${tid}, 'report.pdf', 14, ${`att/${ctx.wsId}/${tid}/seed/report.pdf`}, 'application/pdf', 'attachment')
      returning id`;
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).toString('base64');
    const res = await as(`/api/v1/tickets/${tid}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        role: 'agent',
        body: 'see attached',
        body_html: `<p>see attached</p><img src="data:image/png;base64,${pngB64}">`,
        attachment_ids: [att.id],
      }),
    });
    // The pasted image needs object storage, which is unconfigured in tests —
    // the request is refused cleanly rather than emailing a broken message.
    expect(res.status).toBe(503);
    const { error } = await res.json() as any;
    expect(error).toMatch(/storage is not configured/i);
    expect(postmarkCalls).toBe(0);
    // Nothing was claimed, so the file is still available for the next attempt.
    const [row] = await sql<{ message_id: string | null }[]>`select message_id from ticket_attachments where id = ${att.id}`;
    expect(row.message_id).toBeNull();
  });

  it('refuses attachment ids from another ticket without saving the reply', async () => {
    const tid = await seedTicket(`AR-${RUN}-x1`, { email: `cust-x1-${RUN}@acme.test` });
    const other = await seedTicket(`AR-${RUN}-x2`, { email: `cust-x2-${RUN}@acme.test` });
    const [att] = await sql<{ id: string }[]>`
      insert into ticket_attachments (workspace_id, ticket_id, filename, size_bytes, storage_key, mime_type, disposition)
      values (${ctx.wsId}, ${other}, 'theirs.pdf', 10, ${`att/${ctx.wsId}/${other}/seed/theirs.pdf`}, 'application/pdf', 'attachment')
      returning id`;
    const res = await as(`/api/v1/tickets/${tid}/messages`, {
      method: 'POST',
      body: JSON.stringify({ role: 'agent', body: 'here', attachment_ids: [att.id] }),
    });
    expect(res.status).toBe(400);
    expect(postmarkCalls).toBe(0);
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from ticket_messages where ticket_id = ${tid} and role = 'agent'`;
    expect(n).toBe(0);                                // no orphaned reply row
    const [row] = await sql<{ message_id: string | null }[]>`select message_id from ticket_attachments where id = ${att.id}`;
    expect(row.message_id).toBeNull();                // and the other ticket's file is untouched
  });

  it('rejects a body-less, html-less message', async () => {
    const tid = await seedTicket(`AR-${RUN}-empty`, { email: `cust-e-${RUN}@acme.test` });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent' }) });
    expect(res.status).toBe(400);
  });

  it('does not email an internal note', async () => {
    const tid = await seedTicket(`AR-${RUN}-2`, { email: `cust2-${RUN}@acme.test` });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'note', body: 'internal only' }) });
    expect(res.status).toBe(201);
    const { delivery } = await res.json() as any;
    expect(delivery).toBeUndefined();
    expect(postmarkCalls).toBe(0);
  });

  it('rejects a missing address even when an older client omits recipients', async () => {
    const tid = await seedTicket(`AR-${RUN}-3`, { email: null });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'hi' }) });
    expect(res.status).toBe(422);
    expect((await res.json() as any).error).toContain('no usable To address');
    expect(postmarkCalls).toBe(0);
    expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(0);
  });

  it('keeps the synced draft and files when To is empty, including excluded sender addresses', async () => {
    for (const email of [null, 'support@maestro.test']) {
      const tid = await seedTicket(`AR-${RUN}-empty-to-${email ? 'sender' : 'missing'}`, { email });
      const path = `/api/v1/tickets/${tid}`;
      const detail = await (await as(path)).json() as any;
      expect(detail.ticket.reply_recipients.to).toEqual([]);
      expect(detail.ticket.reply_recipients.can_send).toBe(false);
      const file = crypto.randomUUID();
      await sql`insert into ticket_attachments(id,workspace_id,ticket_id,filename,size_bytes,storage_key,mime_type,uploaded_by_user_id)
        values(${file},${ctx.wsId},${tid},'receipt.pdf',16,${'draft-test/'+file},'application/pdf',${admin.userId})`;
      const recipients = { source_message_id: null, to: [], cc: '', mode: 'reply' };
      const saved = await as(path+'/drafts/reply', { method: 'PUT', body: JSON.stringify({
        version: 0, body: '<p>Keep <strong>this reply</strong></p>', recipients, review: null, attachment_ids: [file],
      }) });
      expect(saved.status).toBe(200);
      const before = (await saved.json() as any).draft;
      const res = await as(path+'/messages', { method: 'POST', body: JSON.stringify({
        role: 'agent', body_html: before.body, draft_version: before.version,
        attachment_ids: [file], email_recipients: { ...recipients, cc: [] },
      }) });
      expect(res.status).toBe(422);
      expect((await res.json() as any).error).toContain('Your draft has been kept');
      const after = (await (await as(path+'/drafts/reply')).json() as any).draft;
      expect(after.body).toBe(before.body);
      expect(after.version).toBe(before.version);
      expect(after.recipients).toEqual(before.recipients);
      expect(after.attachments.map((a: any) => a.id)).toEqual([file]);
      expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(0);
      const [attachment] = await sql`select message_id from ticket_attachments where id=${file}`;
      expect(attachment.message_id).toBeNull();
      expect(postmarkCalls).toBe(0);
      const note = await as(path+'/messages', { method: 'POST', body: JSON.stringify({ role: 'note', body: 'Internal note' }) });
      expect(note.status).toBe(201);
    }
  });

  describe('saved send status actions', () => {
  let surveyEnabled: boolean;
  beforeEach(async () => {
    const [choice] = await sql`select send_survey from ticket_statuses where workspace_id=${ctx.wsId} and key='resolved'`;
    surveyEnabled = choice.send_survey;
    await sql`update ticket_statuses set send_survey=false where workspace_id=${ctx.wsId} and key='resolved'`;
  });
  afterEach(async () => {
    await sql`update ticket_statuses set send_survey=${surveyEnabled} where workspace_id=${ctx.wsId} and key='resolved'`;
  });

  it('finishes send and resolve on the server and exposes sending and resolution in both activity views', async () => {
    const tid = await seedTicket(`AR-${RUN}-resolve`, { email: 'resolve@example.test' });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
      role: 'agent', body: 'Synthetic reply', after_send: { status: 'resolved', reason: null },
    }) });
    expect(res.status).toBe(201);
    const body: any = await res.json();
    expect(body.delivery.emailed).toBe(true);
    const detail: any = await (await as(`/api/v1/tickets/${tid}`)).json();
    expect(detail.ticket.status_key).toBe('resolved');
    const queue: any = await (await as('/api/v1/tickets/work-index?scope=outstanding')).json();
    expect(queue.tickets.some((t: any) => t.id === tid)).toBe(false);
    expect(detail.ticket.activity.some((e: any) => e.kind === 'sent')).toBe(true);
    expect(detail.ticket.activity.some((e: any) => e.kind === 'status')).toBe(true);
    const feed: any = await (await as(`/api/v1/activity?ticket=${tid}`)).json();
    expect(feed.events.filter((e: any) => e.kind === 'sent')).toHaveLength(1);
    expect(feed.events.filter((e: any) => e.kind === 'status')).toHaveLength(1);
    expect(postmarkCalls).toBe(1);
  });

  it('finishes delayed delivery once without sending a second reply', async () => {
    const tid = await seedTicket(`AR-${RUN}-late-resolve`, { email: 'late@example.test' });
    failMail = true;
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
      role: 'agent', body: 'Synthetic delayed reply', after_send: { status: 'resolved', reason: null },
    }) });
    const body: any = await res.json();
    expect(body.delivery.emailed).toBe(false);
    expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe('open');
    const { processDeliveryEvent } = await import('./lib/postmark-delivery.js');
    const receipt = { RecordType: 'Delivery' as const, MessageStream: 'outbound' as const,
      MessageID: providerId, Recipient: 'late@example.test', DeliveredAt: new Date().toISOString(), Metadata: lastBody.Metadata };
    await processDeliveryEvent(receipt);
    await processDeliveryEvent(receipt);
    expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe('resolved');
    expect(await sql`select id from events where entity_id=${tid} and kind='status'`).toHaveLength(1);
    expect(postmarkCalls).toBe(1);
    await as(`/api/v1/tickets/${tid}`, { method: 'PATCH', body: JSON.stringify({ status_option_key: 'open' }) });
    await processDeliveryEvent(receipt);
    expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe('open');
  });

  it('runs the configured resolution survey once even when delivery receipts repeat', async () => {
    await sql`update ticket_statuses set send_survey=true where workspace_id=${ctx.wsId} and key='resolved'`;
    const tid = await seedTicket(`AR-${RUN}-action-survey`, { email: 'action-survey@example.test' });
    const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
      role: 'agent', body: 'Synthetic reply', after_send: { status: 'resolved', reason: null },
    }) });
    const body: any = await response.json();
    expect(response.status).toBe(201);
    expect(postmarkCalls).toBe(2);
    expect((await sql`select csat_requested_at from tickets where id=${tid}`)[0].csat_requested_at).not.toBeNull();
    const { processDeliveryEvent } = await import('./lib/postmark-delivery.js');
    const receipt = { RecordType: 'Delivery' as const, MessageStream: 'outbound' as const,
      MessageID: providerId, Recipient: 'action-survey@example.test', DeliveredAt: new Date().toISOString(),
      Metadata: { workspace_id: ctx.wsId, message_id: body.message.id, send_attempt_id: body.message.email_metadata.send_attempt_id } };
    await processDeliveryEvent(receipt);
    await processDeliveryEvent(receipt);
    expect(postmarkCalls).toBe(2);
    expect(await sql`select id from events where entity_id=${tid} and kind='status'`).toHaveLength(1);
  });

  it('does not apply an old send action after a new reply, a status change, or revoked access', async () => {
    for (const scenario of ['reply', 'backdated-reply', 'status', 'access']) {
      const recipient = `stale-${scenario}@example.test`;
      const tid = await seedTicket(`AR-${RUN}-stale-${scenario}`, { email: recipient });
      failMail = true;
      const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
        role: 'agent', body: 'Synthetic stale reply', after_send: { status: 'resolved', reason: null },
      }) });
      expect(res.status).toBe(201);
      if (scenario === 'reply' || scenario === 'backdated-reply') await sql`insert into ticket_messages(workspace_id,ticket_id,role,author_label,body,created_at)
        values(${ctx.wsId},${tid},'customer','Synthetic customer','A newer question',${scenario === 'backdated-reply' ? new Date('2020-01-01') : new Date()})`;
      if (scenario === 'status') await as(`/api/v1/tickets/${tid}`, { method: 'PATCH', body: JSON.stringify({ status_option_key: 'pending' }) });
      if (scenario === 'access') await sql`update workspace_members set active=false where workspace_id=${ctx.wsId} and user_id=${admin.userId}`;
      try {
        const { processDeliveryEvent } = await import('./lib/postmark-delivery.js');
        await processDeliveryEvent({ RecordType: 'Delivery', MessageStream: 'outbound', MessageID: providerId,
          Recipient: recipient, DeliveredAt: new Date().toISOString(), Metadata: lastBody.Metadata });
        expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe(scenario === 'status' ? 'pending' : 'open');
        const [message] = await sql`select email_metadata from ticket_messages where id=${lastBody.Metadata.message_id}`;
        expect(message.email_metadata.after_send.state).toBe('review');
        expect(message.email_metadata.status).toBe('sent');
      } finally {
        await sql`update workspace_members set active=true where workspace_id=${ctx.wsId} and user_id=${admin.userId}`;
      }
    }
    expect(postmarkCalls).toBe(4);
  });

  it('rejects unavailable statuses, missing reasons and note actions before sending', async () => {
    const tid = await seedTicket(`AR-${RUN}-invalid-action`, { email: 'invalid@example.test' });
    for (const [role, status] of [['agent','missing'], ['agent','closed'], ['note','resolved']]) {
      const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
        role, body: 'Must not send', after_send: { status, reason: null },
      }) });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    await sql`update ticket_statuses set reason_required=true where workspace_id=${ctx.wsId} and key='resolved'`;
    try {
      expect((await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
        role: 'agent', body: 'Must not send', after_send: { status: 'resolved', reason: null },
      }) })).status).toBe(400);
    } finally {
      await sql`update ticket_statuses set reason_required=false where workspace_id=${ctx.wsId} and key='resolved'`;
    }
    expect(postmarkCalls).toBe(0);
    expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(0);
  });

  it('requires status permissions before sending and again after delayed confirmation', async () => {
    const [role] = await sql`select r.* from roles r join workspace_members wm on wm.role_id=r.id
      where wm.workspace_id=${ctx.wsId} and wm.user_id=${admin.userId}`;
    const denied = await seedTicket(`AR-${RUN}-denied-action`, { email: 'denied@example.test' });
    const late = await seedTicket(`AR-${RUN}-revoked-role`, { email: 'revoked-role@example.test' });
    failMail = true;
    const sent = await as(`/api/v1/tickets/${late}/messages`, { method: 'POST', body: JSON.stringify({
      role: 'agent', body: 'Synthetic reply', after_send: { status: 'resolved', reason: null },
    }) });
    expect(sent.status).toBe(201);
    await sql`update roles set is_admin=false,permissions=${sql.json({ 'tickets.reply': true, 'tickets.view_all': true })} where id=${role.id}`;
    try {
      const response = await as(`/api/v1/tickets/${denied}/messages`, { method: 'POST', body: JSON.stringify({
        role: 'agent', body: 'Must not send', after_send: { status: 'resolved', reason: null },
      }) });
      expect(response.status).toBe(403);
      const { processDeliveryEvent } = await import('./lib/postmark-delivery.js');
      await processDeliveryEvent({ RecordType: 'Delivery', MessageStream: 'outbound', MessageID: providerId,
        Recipient: 'revoked-role@example.test', DeliveredAt: new Date().toISOString(), Metadata: lastBody.Metadata });
      expect((await sql`select status_key from tickets where id=${late}`)[0].status_key).toBe('open');
      expect(postmarkCalls).toBe(1);
    } finally {
      await sql`update roles set is_admin=${role.is_admin},permissions=${role.permissions ? sql.json(role.permissions) : null} where id=${role.id}`;
    }
  });

  it('retries a refused email on its original message and completes the saved status action', async () => {
    const tid = await seedTicket(`AR-${RUN}-retry-action`, { email: 'retry-action@example.test' });
    refuseMail = true;
    const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
      role: 'agent', body: 'Synthetic reply', after_send: { status: 'resolved', reason: null },
    }) });
    const body: any = await response.json();
    expect(body.delivery.emailed).toBe(false);
    refuseMail = false;
    const retried = await as(`/api/v1/tickets/${tid}/messages/${body.message.id}/retry`, { method: 'POST', body: '{}' });
    expect(retried.status).toBe(200);
    expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe('resolved');
    expect(await sql`select id from ticket_messages where ticket_id=${tid}`).toHaveLength(1);
    expect(await sql`select id from events where entity_id=${tid} and kind='status'`).toHaveLength(1);
    expect(postmarkCalls).toBe(2);
  });

  it('keeps confirmed delivery when status history fails and finishes on a repeated receipt', async () => {
    const tid = await seedTicket(`AR-${RUN}-action-rollback`, { email: 'rollback@example.test' });
    const constraint = 'reply_status_failure_' + RUN;
    await sql.unsafe(`alter table events add constraint ${constraint} check (entity_id <> '${tid}'::uuid or kind <> 'status') not valid`);
    let body: any;
    try {
      const response = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({
        role: 'agent', body: 'Synthetic reply', after_send: { status: 'resolved', reason: null },
      }) });
      expect(response.status).toBe(201);
      body = await response.json();
      expect(body.delivery.emailed).toBe(true);
      expect(body.message.email_metadata.after_send.state).toBe('pending');
      expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe('open');
      expect(await sql`select id from events where entity_id=${tid}`).toHaveLength(0);
    } finally { await sql.unsafe(`alter table events drop constraint ${constraint}`); }
    const { processDeliveryEvent } = await import('./lib/postmark-delivery.js');
    await processDeliveryEvent({ RecordType: 'Delivery', MessageStream: 'outbound', MessageID: providerId,
      Recipient: 'rollback@example.test', DeliveredAt: new Date().toISOString(), Metadata: lastBody.Metadata });
    expect((await sql`select status_key from tickets where id=${tid}`)[0].status_key).toBe('resolved');
    expect(await sql`select id from events where entity_id=${tid} and kind='status'`).toHaveLength(1);
    expect(postmarkCalls).toBe(1);
  });

  });

  it('skips hard-bounced / spam-flagged addresses', async () => {
    const tid = await seedTicket(`AR-${RUN}-4`, { email: `bounced-${RUN}@acme.test`, bounce: 'hard' });
    const res = await as(`/api/v1/tickets/${tid}/messages`, { method: 'POST', body: JSON.stringify({ role: 'agent', body: 'hi' }) });
    const { delivery } = await res.json() as any;
    expect(delivery.emailed).toBe(false);
    expect(delivery.reason).toBe('email_suppressed');
    expect(postmarkCalls).toBe(0);
  });
});
