import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';

(process.env.RUN_DB_TESTS ? describe : describe.skip)('knowledge article permissions', () => {
  let app: typeof import('./index.js').default;
  let sql: ReturnType<typeof import('./lib/db.js').getDb>;
  const users: { id: string; token: string }[] = [];
  const workspaces: string[] = [];
  let adminRole: string, memberRole: string;
  const content = { title: 'Withdrawal policy', category: 'Help', body: 'Reviewed content' };

  function request(method: string, path = '', body?: object, user = 0, workspace = 0) {
    return app.request('/api/v1/kb-articles' + path, {
      method,
      headers: { Authorization: `Bearer ${users[user].token}`, 'X-Workspace-Id': workspaces[workspace], 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  async function create(status = 'draft', user = 0) {
    const response = await request('POST', '', { ...content, status }, user);
    expect(response.status).toBe(201);
    return (await response.json() as { article: { id: string; status: string } }).article;
  }
  beforeAll(async () => {
    app = (await import('./index.js')).default;
    sql = (await import('./lib/db.js')).getDb();
    const { auth } = await import('./lib/auth.js');
    const run = crypto.randomUUID();
    for (let i = 0; i < 3; i++) {
      const signed = await auth.api.signUpEmail({ body: {
        email: `kb-permissions-${run}-${i}@t.test`, password: 'test-password-12345', name: 'KB permissions test',
      } });
      users.push({ id: signed.user.id, token: signed.token! });
    }
    for (let i = 0; i < 2; i++) {
      const [row] = await sql`select provision_brand('KB permissions', ${'kb-permissions-' + run + '-' + i}) as id`;
      workspaces.push(row.id);
      const [admin] = await sql`select id from roles where workspace_id=${row.id} and is_admin=true limit 1`;
      await sql`insert into workspace_members(workspace_id,user_id,role_id,active) values(${row.id},${users[0].id},${admin.id},true)`;
      if (i === 0) adminRole = admin.id;
    }
    const [member] = await sql`select id from roles where workspace_id=${workspaces[0]} and is_admin=false limit 1`;
    memberRole = member.id;
    await sql`insert into workspace_members(workspace_id,user_id,role_id,active) values(${workspaces[0]},${users[1].id},${memberRole},true)`;
    await sql`update users set is_platform_admin=true where id=${users[2].id}`;
  }, 30000);
  afterAll(async () => {
    if (!sql) return;
    for (const id of workspaces) await sql`delete from workspaces where id=${id}`;
    for (const user of users) await sql`delete from users where id=${user.id}`;
  });

  it('rejects member creation, status changes, live edits and deletion without changing data', async () => {
    const draft = await create(), published = await create('published');
    const before = await sql`select id,title,body,status from kb_articles where workspace_id=${workspaces[0]} order by id`;
    for (const payload of [content, { ...content, status: 'draft' }, { ...content, status: 'published' }]) {
      const response = await request('POST', '', payload, 1);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Your role does not allow this action.', permission: 'tools.kb' });
    }
    for (const article of [draft, published]) {
      for (const payload of [{ status: 'published' }, { status: 'archived' }, { status: 'draft' }, { body: 'Bypass' }, { title: 'Bypass', category: 'Changed' }]) {
        expect((await request('PATCH', '/' + article.id, payload, 1)).status).toBe(403);
      }
      expect((await request('DELETE', '/' + article.id, undefined, 1)).status).toBe(403);
    }
    const after = await sql`select id,title,body,status from kb_articles where workspace_id=${workspaces[0]} order by id`;
    expect(after).toEqual(before);
  });

  it('allows admin lifecycle operations, including the PATCH requests used by bulk publishing', async () => {
    for (const user of [0, 2]) {
      const drafts = [await create('draft', user), await create('draft', user)];
      for (const article of drafts) {
        const response = await request('PATCH', '/' + article.id, { status: 'published' }, user);
        expect(response.status).toBe(200);
        expect((await response.json() as { article: { status: string } }).article.status).toBe('published');
      }
      const id = drafts[0].id;
      expect((await request('PATCH', '/' + id, { body: 'Admin edit', status: 'archived' }, user)).status).toBe(200);
      expect((await request('DELETE', '/' + id, undefined, user)).status).toBe(204);
      expect(await sql`select id from kb_articles where id=${id}`).toHaveLength(0);
    }
  });

  it('rechecks roles between requests and rejects inactive members and revoked platform admins', async () => {
    const first = await create(), second = await create();
    try {
      expect((await request('PATCH', '/' + first.id, { status: 'published' })).status).toBe(200);
      await sql`update workspace_members set role_id=${memberRole} where workspace_id=${workspaces[0]} and user_id=${users[0].id}`;
      expect((await request('PATCH', '/' + second.id, { status: 'published' })).status).toBe(403);
      await sql`update workspace_members set role_id=${adminRole},active=false where workspace_id=${workspaces[0]} and user_id=${users[0].id}`;
      expect((await request('PATCH', '/' + second.id, { status: 'published' })).status).toBe(403);
      await sql`update users set is_platform_admin=false where id=${users[2].id}`;
      expect((await request('PATCH', '/' + second.id, { status: 'published' }, 2)).status).toBe(403);
      const [row] = await sql`select status from kb_articles where id=${second.id}`;
      expect(row.status).toBe('draft');
    } finally {
      await sql`update workspace_members set role_id=${adminRole},active=true where workspace_id=${workspaces[0]} and user_id=${users[0].id}`;
      await sql`update users set is_platform_admin=true where id=${users[2].id}`;
    }
  });

  it('preserves workspace isolation even for an admin of both workspaces', async () => {
    const article = await create();
    expect((await request('PATCH', '/' + article.id, { status: 'published' }, 0, 1)).status).toBe(404);
    expect((await request('DELETE', '/' + article.id, undefined, 0, 1)).status).toBe(204);
    const [row] = await sql`select status from kb_articles where id=${article.id}`;
    expect(row.status).toBe('draft');
    const response = await request('GET', '', undefined, 0, 1);
    expect((await response.json() as { articles: { id: string }[] }).articles.some(a => a.id === article.id)).toBe(false);
    expect((await request('PATCH', '/' + article.id, { status: 'published' }, 1, 1)).status).toBe(403);
  });

  it('updates timestamps only for content or status changes, not views, votes or no-op saves', async () => {
    const article = await create();
    const stamp = async () => (await sql`select updated_at::text as stamp from kb_articles where id=${article.id}`)[0].stamp;
    const original = await stamp();
    await request('POST', '/' + article.id + '/view', undefined, 1);
    await request('POST', '/' + article.id + '/vote', { direction: 'up' }, 1);
    await request('PATCH', '/' + article.id, { body: content.body });
    expect(await stamp()).toBe(original);
    await request('PATCH', '/' + article.id, { body: 'Edited content' });
    const edited = await stamp();
    expect(edited).not.toBe(original);
    await request('PATCH', '/' + article.id, { status: 'published' });
    expect(await stamp()).not.toBe(edited);
  });

  it('suggests portal articles by keyword, with no AI call, credit or cross-brand leak', async () => {
    const { suggestKbForQuestion } = await import('./lib/kb-suggest.js');
    const { anthropic } = await import('./lib/anthropic.js');
    const provider = spyOn(anthropic.messages, 'create').mockImplementation((() => { throw new Error('provider must not be called'); }) as never);
    const ws = workspaces[0];
    await sql`update workspaces set ai_credits_micro = 0 where id = ${ws}`;
    await sql`insert into kb_articles (workspace_id,display_id,title,body,category,status) values
      (${ws},'SUG-TITLE','Quasarfixture withdrawal delays','Why a payout can take longer.','Payments','published'),
      (${ws},'SUG-BODY','Payment timings','A quasarfixture withdrawal is reviewed within a day.','Payments','published'),
      (${ws},'SUG-ONE','Quasarfixture bonus terms','Wagering rules.','Bonuses','published'),
      (${ws},'SUG-FILLER','What has changed','Source: none. Language: en. Jurisdiction: Not specified. This has not been done.','Help','published'),
      (${ws},'SUG-DRAFT','Quasarfixture withdrawal draft','Draft secret','Payments','draft'),
      (${workspaces[1]},'SUG-OTHER','Quasarfixture withdrawal','Other brand secret','Payments','published')`;
    try {
      const ids = async (question: string) => (await suggestKbForQuestion({ workspaceId: ws, question })).suggestions.map(s => s.article_id);
      const question = 'My quasarfixture withdrawal has not arrived';
      // Two shared topic words are needed; a word in the title counts twice.
      expect(await ids(question)).toEqual(['SUG-TITLE', 'SUG-BODY']);
      // More shared words outrank a title match.
      expect((await ids('quasarfixture withdrawal reviewed within payment'))[0]).toBe('SUG-BODY');
      // A one-word question may match on that word alone.
      expect((await ids('quasarfixture')).sort()).toEqual(['SUG-BODY', 'SUG-ONE', 'SUG-TITLE']);
      // Filler words and the imported-article header are not a match.
      expect(await ids('Why has this not been specified? What is the source language')).toEqual([]);
      expect(await ids('zzznomatchingterm please')).toEqual([]);
      expect(await ids('!?')).toEqual([]);

      // One market among the matches (a single-market brand): kept.
      await sql`insert into kb_articles (workspace_id,display_id,title,body,category,status) values
        (${ws},'SUG-CA','[en-ca] Quasarfixture withdrawal limits','Canada only.','Payments · en-ca','published')`;
      expect(await ids(question)).toContain('SUG-CA');
      // The same market spelled as a country name is still one market.
      const [canada] = await sql`select id from kb_articles where workspace_id = ${ws} and display_id = 'SUG-CA'`;
      await sql`insert into knowledge_sources (workspace_id,article_id,kind,title,locator,fingerprint,jurisdiction) values
        (${ws},${canada.id},'url','Limits CA','https://example.test/limits-ca',${'sug-ca-' + ws},'Canada')`;
      expect(await ids(question)).toContain('SUG-CA');
      // Several markets: which one applies is unknown, so none is suggested,
      // including an article where only one of its sources names a market.
      const [multi] = await sql`insert into kb_articles (workspace_id,display_id,title,body,category,status) values
        (${ws},'SUG-MULTI','Quasarfixture withdrawal rules','Rules.','Payments','published') returning id`;
      await sql`insert into knowledge_sources (workspace_id,article_id,kind,title,locator,fingerprint,jurisdiction) values
        (${ws},${multi.id},'url','Rules DE','https://example.test/rules-de',${'sug-de-' + ws},'DE'),
        (${ws},${multi.id},'url','Rules','https://example.test/rules',${'sug-any-' + ws},'')`;
      await sql`insert into kb_articles (workspace_id,display_id,title,body,category,status) values
        (${ws},'SUG-GB','[en-gb] Quasarfixture withdrawal limits','UK only.','Payments · en-gb','published')`;
      expect(await ids(question)).toEqual(['SUG-TITLE', 'SUG-BODY']);
      // Many strong matches for one market must not hide that another market
      // also matched further down the list.
      await sql`insert into kb_articles (workspace_id,display_id,title,body,category,status)
        select ${ws},'SUG-CA-' || n,'[en-ca] Quasarfixture withdrawal guide ' || n,'Quasarfixture withdrawal steps.','Payments · en-ca','published'
        from generate_series(1,35) n`;
      expect(await ids(question)).toEqual(['SUG-TITLE', 'SUG-BODY']);

      // The public portal route returns the same ids and nothing else.
      const [{ slug }] = await sql`select slug from workspaces where id = ${ws}`;
      const portal = await app.request(`/api/v1/public/${slug}/kb-suggest`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }) });
      expect(portal.status).toBe(200);
      expect(await portal.json()).toEqual({ suggestions: [{ article_id: 'SUG-TITLE' }, { article_id: 'SUG-BODY' }] });
      expect(provider).not.toHaveBeenCalled();
      const [log] = await sql`select count(*)::int as n from ai_usage_log where workspace_id = ${ws} and action = 'kb_suggest'`;
      expect(log.n).toBe(0);
    } finally {
      provider.mockRestore();
      await sql`delete from knowledge_sources where workspace_id = ${ws} and fingerprint like 'sug-%'`;
      await sql`delete from kb_articles where display_id like 'SUG-%' and workspace_id in ${sql(workspaces)}`;
    }
  });

  it('keeps reading, viewing and helpfulness voting available to members', async () => {
    const article = await create('published');
    expect((await request('GET', '', undefined, 1)).status).toBe(200);
    expect((await request('POST', '/' + article.id + '/view', undefined, 1)).status).toBe(200);
    const vote = await request('POST', '/' + article.id + '/vote', { direction: 'up' }, 1);
    expect(vote.status).toBe(200);
    expect((await vote.json() as { my_vote: number }).my_vote).toBe(1);
    expect((await request('POST', '/' + article.id + '/vote', { direction: 'clear' }, 1)).status).toBe(200);
  });
});
