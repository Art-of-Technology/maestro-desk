import { Hono } from 'hono';
import { z } from 'zod';
import { bodyLimit } from 'hono/body-limit';
import { env } from '../lib/env.js';
import { getDb } from '../lib/db.js';

// Mounted inside god, after requirePlatformAdmin; the service key never reaches the browser.
export const translationLanguages = new Hono();
translationLanguages.use('*', bodyLimit({ maxSize: 1024 }));
translationLanguages.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
const Code = z.string().regex(/^[a-z]{2}$/);
const Status = z.object({
  active: Code.nullable(),
  languages: z.array(z.object({
    code: Code, name: z.string().min(1).max(80), bytes: z.number().int().min(0).max(2 ** 31),
    status: z.enum(['available', 'installed', 'downloading', 'checking', 'installing', 'failed']),
    message: z.string().max(300).nullable(),
  })).max(100),
});

async function service(code?: string) {
  if (!env.TRANSLATE_URL || !env.TRANSLATE_API_KEY) throw new Error('Translation service is not configured');
  const response = await fetch(env.TRANSLATE_URL + '/admin/languages' + (code ? '/install' : ''), {
    method: code ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${env.TRANSLATE_API_KEY}`, 'Content-Type': 'application/json' },
    ...(code ? { body: JSON.stringify({ code }) } : {}),
  });
  if (response.status === 409) return { error: 'Installation cannot start. Another language may be installing, or the server may need more storage.' } as const;
  if (response.status === 400) return { error: 'This language is not available in the catalogue. Refresh the list.' } as const;
  if (!response.ok) throw new Error('Translation service unavailable');
  return Status.parse(await response.json());
}

translationLanguages.get('/', async c => {
  try {
    const result = await service();
    return c.json(result, 'error' in result ? 409 : 200);
  } catch { return c.json({ error: 'Translation languages could not be loaded. Try again later.' }, 503); }
});

translationLanguages.post('/install', async c => {
  const input = z.object({ code: Code }).strict().safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Choose a language from the catalogue.' }, 400);
  try {
    const sql = getDb();
    const [bucket] = await sql`select id from workspaces where is_unrouted_bucket=true`;
    if (!bucket) return c.json({ error: 'Platform configuration is unavailable.' }, 503);
    // Fail closed: the usual best-effort audit helper cannot guarantee a recorded request.
    await sql`insert into audit_events (workspace_id, actor_user_id, action, target_type, metadata)
      values (${bucket.id}, ${c.get('userId')}, 'translation_language.install_requested', 'platform',
        ${sql.json({ language: input.data.code })})`;
    const result = await service(input.data.code);
    if ('error' in result) return c.json(result, 409);
    return c.json(result, 202);
  } catch { return c.json({ error: 'Installation could not be confirmed. Refresh the list before trying again.' }, 503); }
});
