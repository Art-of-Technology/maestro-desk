import { describe, it, expect } from 'bun:test';
import { env } from './lib/env.js';

const dbTests = process.env.RUN_DB_TESTS ? describe : describe.skip;
dbTests('Platform Admin translation languages', () => {
  it('checks current admin status, validates requests, audits installs and hides service secrets', async () => {
    const app = (await import('./index.js')).default;
    const { auth } = await import('./lib/auth.js');
    const sql = (await import('./lib/db.js')).getDb();
    const user = await auth.api.signUpEmail({ body: { email: `languages-${Date.now()}@example.invalid`, password: 'test-password-12345', name: 'Language test' } });
    const headers = { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' };
    const path = '/api/v1/god/translation-languages';
    const saved = { url: env.TRANSLATE_URL, key: env.TRANSLATE_API_KEY, fetch: globalThis.fetch };
    let calls = 0, unavailable = false;
    env.TRANSLATE_URL = 'https://translator.invalid'; env.TRANSLATE_API_KEY = 'service-secret';
    const result = { active: null, languages: [{ code: 'de', name: 'German', bytes: 120, status: 'available', message: null }] };
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
      calls++;
      expect(String(input)).toStartWith('https://translator.invalid/admin/languages');
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer service-secret');
      if (options?.method === 'POST') {
        const [audit] = await sql`select metadata from audit_events where actor_user_id=${user.user.id}
          and action='translation_language.install_requested' order by created_at desc limit 1`;
        expect(audit?.metadata).toEqual({ language: 'de' });
      }
      if (unavailable) throw new Error('service-secret');
      return Response.json(result);
    }) as typeof fetch;
    try {
      expect((await app.request(path)).status).toBe(401);
      expect((await app.request(path, { headers })).status).toBe(403);
      expect((await app.request(path + '/install', { method: 'POST', headers, body: '{"code":"de"}' })).status).toBe(403);
      expect(calls).toBe(0);
      await sql`update users set is_platform_admin=true where id=${user.user.id}`;
      expect((await app.request(path, { headers })).status).toBe(200);
      for (const body of [{ code: '../de' }, { code: 'de', url: 'http://internal' }]) {
        expect((await app.request(path + '/install', { method: 'POST', headers, body: JSON.stringify(body) })).status).toBe(400);
      }
      const started = await app.request(path + '/install', { method: 'POST', headers, body: '{"code":"de"}' });
      expect(started.status).toBe(202);
      expect(await started.json()).toEqual(result);
      const [audit] = await sql`select metadata from audit_events where actor_user_id=${user.user.id} and action='translation_language.install_requested'`;
      expect(audit.metadata).toEqual({ language: 'de' });
      const [facts] = await sql`select audit_metadata_facts('translation_language.install_requested',
        '{"language":"private free text","url":"https://private.invalid"}') value`;
      expect(facts.value).toEqual({});
      unavailable = true;
      expect((await app.request(path + '/install', { method: 'POST', headers, body: '{"code":"de"}' })).status).toBe(503);
      const [requests] = await sql`select count(*)::int total from audit_events where actor_user_id=${user.user.id}
        and action='translation_language.install_requested'`;
      expect(requests.total).toBe(2);
      const outage = await app.request(path, { headers });
      expect(outage.status).toBe(503); expect(await outage.text()).not.toContain('service-secret');
      await sql`update users set is_platform_admin=false where id=${user.user.id}`;
      expect((await app.request(path, { headers })).status).toBe(403);
    } finally {
      globalThis.fetch = saved.fetch; env.TRANSLATE_URL = saved.url; env.TRANSLATE_API_KEY = saved.key;
      // Audit actors must remain: the audit log intentionally rejects FK rewrites.
      await sql`update users set is_platform_admin=false where id=${user.user.id}`;
    }
  }, 60000);
});
