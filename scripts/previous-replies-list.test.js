import { test, expect, mock } from 'bun:test';

const ticket = { id: 'TK-test', _uuid: 'ticket-uuid', subject: 'Withdrawal delayed' };
const actions = {};
const inserted = [], aiCalls = [], paths = [];
let response = { examples: [] }, permissions = new Set(['tools.ai']), workspace = 'ws-1';
let modal = null;
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
globalThis.window = { escHtml: escape, escAttr: escape };
globalThis.document = { getElementById: id => id === 'previous-replies-status' ? modal?.status : null };
mock.module('../web/js/core/data.js', () => ({ TICKETS: [ticket] }));
mock.module('../web/js/core/state.js', () => ({ COMPOSE_TAB: 'reply' }));
mock.module('../web/js/core/api-client.js', () => ({
  apiGet: async path => { paths.push(path); if (response instanceof Error) throw response; return response; },
  getJwt: () => 'session', getWorkspaceId: () => workspace,
}));
mock.module('../web/js/core/permissions.js', () => ({ can: key => permissions.has(key) }));
mock.module('../web/js/core/modal.js', () => ({
  showModal: (title, body) => { const host = { innerHTML: body }; modal = { title, host, status: { isConnected: true, closest: () => host } }; },
  closeModal: () => { modal = null; },
}));
mock.module('../web/js/core/event-delegation.js', () => ({ registerActions: map => Object.assign(actions, map) }));
mock.module('../web/js/tickets/template-content.js', () => ({ appendTemplate: async (t, template) => { inserted.push([t.id, template]); return false; } }));
mock.module('../web/js/ai/reply.js', () => ({ aiAction: async (id, verb) => { aiCalls.push([id, verb]); } }));
const { showPreviousReplies } = await import('../web/js/ai/previous-replies.js');

test('lists past replies from the free endpoint and inserts one through the template preview', async () => {
  response = { examples: [{ id: 'TK-9', title: 'Cashout <b>late</b>', question: 'Where is my payout?', reply: 'Hi {name}, check {transaction_reference}.' }] };
  await showPreviousReplies('TK-test');
  expect(paths.at(-1)).toBe('/api/v1/tickets/ticket-uuid/previous-replies');
  const html = modal.host.innerHTML;
  expect(html).toContain('TK-9');
  expect(html).toContain('Cashout &lt;b&gt;late&lt;/b&gt;');
  expect(html).not.toContain('<b>late</b>');
  expect(html).toContain('data-action="previousReplies.use"');
  expect(html).toContain('data-action="previousReplies.writeWithAi"');
  await actions['previousReplies.use']({ ticketId: 'TK-test', index: '0' });
  expect(inserted.at(-1)).toEqual(['TK-test', { text: 'Hi {name}, check {transaction_reference}.', html: null }]);
  // An index that is not on screen, or another ticket, inserts nothing.
  const before = inserted.length;
  await actions['previousReplies.use']({ ticketId: 'TK-test', index: '4' });
  await actions['previousReplies.use']({ ticketId: 'TK-other', index: '0' });
  expect(inserted.length).toBe(before);
});

test('no matches and failures are explained; AI writing is offered only with the AI permission', async () => {
  response = { examples: [] };
  await showPreviousReplies('TK-test');
  expect(modal.host.innerHTML).toContain('No similar questions were found');
  // Writing with AI drafts from the matches, so it is not offered without any.
  expect(modal.host.innerHTML).not.toContain('previousReplies.writeWithAi');
  response = { examples: [{ id: 'TK-9', title: 'Old', question: 'q', reply: 'r' }] };
  await showPreviousReplies('TK-test');
  expect(modal.host.innerHTML).toContain('previousReplies.writeWithAi');
  await actions['previousReplies.writeWithAi']({ ticketId: 'TK-test' });
  expect(aiCalls.at(-1)).toEqual(['TK-test', 'similar']);
  expect(modal).toBeNull();
  permissions = new Set();
  await showPreviousReplies('TK-test');
  expect(modal.host.innerHTML).not.toContain('previousReplies.writeWithAi');
  response = Object.assign(new Error('nope'), { status: 500 });
  await showPreviousReplies('TK-test');
  expect(modal.host.innerHTML).toContain('Could not load similar replies');
  await actions['previousReplies.use']({ ticketId: 'TK-test', index: '0' });
  expect(inserted.length).toBe(1);
});

test('a second search replaces one that is still running', async () => {
  permissions = new Set(['tools.ai']);
  let release;
  response = { examples: [{ id: 'TK-slow', title: 'Slow', question: 'q', reply: 'slow reply' }] };
  const slow = { then: resolve => { release = () => resolve({ examples: [{ id: 'TK-slow', title: 'Slow', question: 'q', reply: 'slow reply' }] }); } };
  response = slow;
  const first = showPreviousReplies('TK-test');
  response = { examples: [{ id: 'TK-fast', title: 'Fast', question: 'q', reply: 'fast reply' }] };
  await showPreviousReplies('TK-test');
  expect(modal.host.innerHTML).toContain('TK-fast');
  release(); await first;
  expect(modal.host.innerHTML).toContain('TK-fast');
  expect(modal.host.innerHTML).not.toContain('TK-slow');
  await actions['previousReplies.use']({ ticketId: 'TK-test', index: '0' });
  expect(inserted.at(-1)[1].text).toBe('fast reply');
});

test('a reply that was cut short is shown but cannot be inserted', async () => {
  response = { examples: [{ id: 'TK-long', title: 'Long', question: 'q', reply: 'start of a long reply', truncated: true }] };
  await showPreviousReplies('TK-test');
  expect(modal.host.innerHTML).toContain('cannot be inserted');
  expect(modal.host.innerHTML).not.toContain('previousReplies.use');
  const before = inserted.length;
  await actions['previousReplies.use']({ ticketId: 'TK-test', index: '0' });
  expect(inserted.length).toBe(before);
});

test('a result that arrives after the brand changed is not shown', async () => {
  response = { examples: [{ id: 'TK-9', title: 'Old', question: 'q', reply: 'r' }] };
  const original = modal;
  const pending = showPreviousReplies('TK-test');
  workspace = 'ws-2';
  await pending;
  expect(modal.host.innerHTML).toContain('Looking for similar replies');
  workspace = 'ws-1';
  expect(original).not.toBe(modal);
});
