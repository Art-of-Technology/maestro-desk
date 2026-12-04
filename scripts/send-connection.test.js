import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { apiGet } from '../web/js/core/api-client.js';

const source = readFileSync(new URL('../web/js/tickets/send-connection.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '').replaceAll('export ', '');

test('connection checks handle healthy, offline, database failure and invalid responses without credentials or writes', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const scenario of ['healthy', 'offline', 'database', 'gateway', 'invalid']) {
      const requests = [];
      globalThis.fetch = async (url, options) => {
        requests.push({ url, options });
        if (scenario === 'offline') throw new TypeError('Failed to fetch');
        if (scenario === 'gateway') return new Response('<html>Bad gateway</html>', { status: 502 });
        if (scenario === 'invalid') return Response.json({ ok: 'true' });
        if (scenario === 'database' && url.endsWith('/ready')) {
          return Response.json({ ok: false, db: 'postgres', error: 'database unavailable' }, { status: 503 });
        }
        return Response.json({ ok: true, ...(url.endsWith('/ready') ? { db: 'postgres' } : {}) });
      };
      const result = await runInNewContext(source + '\ncheckSendConnection()', { apiGet, AbortController, setTimeout, clearTimeout });
      expect(requests).toHaveLength(2);
      for (const { options } of requests) {
        expect(options.method).toBe('GET');
        expect(options.headers.Authorization).toBeUndefined();
        expect(options.headers['X-Workspace-Id']).toBeUndefined();
      }
      expect(result.api).toContain(['healthy', 'database'].includes(scenario) ? 'responding.' : 'could not confirm');
      expect(result.database).toContain(scenario === 'healthy' ? 'responding.' : scenario === 'database' ? 'unavailable.' : 'could not check');
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('both slow requests are aborted after eight seconds and the timeout is cleaned up', async () => {
  let expire, cleared = false;
  const signals = [];
  const pending = runInNewContext(source + '\ncheckSendConnection()', {
    AbortController,
    setTimeout(callback, duration) { expect(duration).toBe(8000); expire = callback; return 42; },
    clearTimeout(timer) { expect(timer).toBe(42); cleared = true; },
    apiGet(_path, { signal }) {
      signals.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    },
  });
  expire();
  const result = await pending;
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(cleared).toBe(true);
  expect(result.api).toContain('could not confirm');
  expect(result.database).toContain('could not check');
});

test('send failure preserves draft cleanup and only opens the connection dialog for the current ticket network error', async () => {
  const detail = readFileSync(new URL('../web/js/tickets/detail.js', import.meta.url), 'utf8');
  const start = detail.indexOf('      if (sentDraft) { try { finishDraftSend');
  const handler = detail.slice(start, detail.indexOf('\n    }', start));
  for (const status of [0, 400, 503]) {
    for (const current of [true, false]) {
      const calls = [];
      const result = await runInNewContext('(async () => {' + handler + '})()', {
        sentDraft: { version: 1 }, id: 'T1', tab: 'reply', err: { status, message: 'Failed' },
        finishDraftSend: () => calls.push('finish'), refreshPersonalDraft: () => calls.push('refresh'),
        scope: 'workspace', jwt: 'session', CURRENT_TICKET: current ? 'T1' : 'T2',
        getWorkspaceId: () => 'workspace', getJwt: () => 'session',
        showSendConnectionError: () => calls.push('dialog'), alert: () => calls.push('alert'),
      });
      expect(result).toBe(false);
      expect(calls).toEqual(['finish', 'refresh', ...(current ? [status === 0 ? 'dialog' : 'alert'] : [])]);
    }
  }
});
