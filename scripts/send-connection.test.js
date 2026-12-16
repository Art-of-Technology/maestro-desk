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
      expect(calls).toEqual(['finish', 'refresh', current && status === 0 ? 'dialog' : 'alert']);
    }
  }
});

test('preparation connection failures offer a check without sending or clearing the draft', async () => {
  const detail = readFileSync(new URL('../web/js/tickets/detail.js', import.meta.url), 'utf8');
  const send = detail.slice(detail.indexOf('async function sendCompose('), detail.indexOf('// Map the server'));
  for (const scenario of ['offline', 'server', 'validation', 'ticket', 'workspace', 'session']) {
    const notices = [], thinking = [];
    const context = {
      TICKETS: [{ id: 'T1', _uuid: 'ticket', replyRecipients: {} }], CURRENT_TICKET: 'T1', COMPOSE_TAB: 'reply',
      document: { getElementById: id => id === 'compose-T1' ? {} : null },
      getPlainText: () => 'Hello', getHtml: () => '<p>Hello</p>', isComposerEmpty: () => false,
      getWorkspaceId: () => 'workspace', getJwt: () => 'session',
      attachmentsUploading: () => false, pendingAttachmentIds: () => ['attachment'],
      replyRecipientPayload: () => ({ to: ['customer@example.test'], cc: [] }),
      latestCustomerText: () => ({ text: 'Question' }), confirmIfOthersComposing: async () => true,
      setAiThinking: value => thinking.push(value),
      prepareAndConfirmCustomerReply: async () => {
        if (scenario === 'ticket') context.CURRENT_TICKET = 'T2';
        if (scenario === 'workspace') context.getWorkspaceId = () => 'other';
        if (scenario === 'session') context.getJwt = () => 'other';
        throw Object.assign(new Error('Preparation failed'), { status: scenario === 'server' ? 503 : scenario === 'validation' ? undefined : 0 });
      },
      showSendConnectionError: options => notices.push(options),
      showToast: message => notices.push(message),
      apiPost: () => { throw Error('Must not send'); },
      prepareDraftSend: () => { throw Error('Must not consume the draft'); },
      clearComposer: () => { throw Error('Must not clear the draft'); },
    };
    const result = await runInNewContext(send + "sendCompose('T1')", context);
    expect(result).toBe(false);
    expect(thinking).toEqual([true, false]);
    expect(notices).toEqual(scenario === 'offline' ? [{ beforeSend: true }] : ['Preparation failed']);
  }
});

test('connection dialog distinguishes preparation failure from an uncertain send and only probes on click', async () => {
  for (const beforeSend of [true, false]) {
    let title, body, confirm;
    const requests = [], attributes = {};
    const button = { style: {}, focus() {} };
    const modal = {
      setAttribute: (key, value) => { attributes[key] = value; },
      querySelector: () => button, querySelectorAll: () => [button],
      parentElement: { addEventListener() {} }, addEventListener() {},
    };
    const result = { closest: () => modal, isConnected: true, replaceChildren() {} };
    runInNewContext(source + `\nshowSendConnectionError(${beforeSend ? '{ beforeSend: true }' : ''})`, {
      document: { activeElement: null, getElementById: () => result, createElement: () => ({}) },
      showModal: (heading, html, callback) => { title = heading; body = html; confirm = callback; },
      apiGet: async path => { requests.push(path); return { ok: true, db: 'postgres' }; },
      AbortController, setTimeout, clearTimeout,
    });
    expect(title).toBe(beforeSend ? 'Reply not sent' : 'Sending could not be confirmed');
    expect(attributes['aria-label']).toBe(title);
    expect(body).toContain(beforeSend ? 'Your reply was not sent and your draft has been kept.' : 'Check the ticket history before sending again');
    expect(requests).toEqual([]);
    await confirm();
    expect(requests).toEqual(['/api/v1/health', '/api/v1/health/ready']);
    expect(button.disabled).toBe(false);
  }
});
