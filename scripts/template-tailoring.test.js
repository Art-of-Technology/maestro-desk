import { beforeEach, expect, mock, test } from 'bun:test';

let workspace = 'one', confirm, inserted, status, fields, preview, modalBody;
let host, jwt, mount, insertions;
mock.module('../web/js/core/data.js', () => ({ CUSTOMERS: [{ id: 'C1', first: 'Sam', brand: 'Example' }] }));
mock.module('../web/js/core/state.js', () => ({ SESSION: { name: 'Agent' }, COMPOSE_TAB: 'reply' }));
mock.module('../web/js/core/api-client.js', () => ({ getWorkspaceId: () => workspace, getJwt: () => jwt }));
mock.module('../web/js/tickets/composer.js', () => ({ mountComposer: async () => mount?.(), appendHtml: (id, html, text) => { insertions++; inserted = { id, html, text }; } }));
mock.module('../web/js/core/modal.js', () => ({ showModal: (_title, body, callback) => { confirm = callback; modalBody = body; }, closeModal() {} }));
globalThis.window = { escHtml: String };
globalThis.document = { getElementById: id => id === 'compose-T1' ? host : id === 'tailor-status' ? status : id === 'tailor-preview' ? preview : fields[id] };
const { resolveTemplate, appendTemplate } = await import('../web/js/tickets/template-content.js');
const ticket = { id: 'T1', customerId: 'C1' };

beforeEach(() => {
  host = { dispatchEvent() {} }; jwt = 'test-session'; mount = null; insertions = 0;
  workspace = 'one'; confirm = null; inserted = null; status = { textContent: '' };
  preview = { textContent: '' };
  fields = { 'tailor-0': { value: '', focus() {}, addEventListener(type, callback) { this.onInput = callback; } } };
});
test('known variables fill automatically; unknown values remain explicit', () => {
  expect(resolveTemplate({ text: 'Hi {name}, {brand}: {ticket}, {agent}, {reference}' }, ticket).text)
    .toBe('Hi Sam, Example: T1, Agent, {reference}');
  expect(resolveTemplate({ text: '{name} {brand} {constructor}' }, { id: 'T2' }).text)
    .toBe('{name} {brand} {constructor}');
});

test('new-ticket responses defer only the ticket number until creation', async () => {
  const pending = { ...ticket, pendingCreation: true };
  expect(resolveTemplate({ text: 'Hi {name}, reference {ticket}.' }, pending).text).toBe('Hi Sam, reference {ticket}.');
  await appendTemplate(pending, { text: 'Hi {name}, reference {ticket}.' });
  expect(modalBody).not.toContain('id="tailor-0"');
  await confirm(); expect(inserted.text).toBe('Hi Sam, reference {ticket}.');
  expect(resolveTemplate({ text: inserted.text }, { ...ticket, id: 'TK-123' }).text).toBe('Hi Sam, reference TK-123.');
  expect(resolveTemplate({ text: '{NAME}: {TICKET}' }, { ...ticket, id: 'TK-123' }).text).toBe('Sam: TK-123');
});
test('tailoring rejects empty fields and unresolved nested variables, then inserts the completed reply', async () => {
  expect(await appendTemplate(ticket, { text: 'Hi {name}, check {reference}.' })).toBe(false);
  expect(inserted).toBeNull();
  await confirm(); expect(status.textContent).toContain('Fill in every field');
  fields['tailor-0'].value = '{another_value}'; await confirm(); expect(inserted).toBeNull();
  fields['tailor-0'].value = 'REF-42'; await confirm();
  expect(inserted.text).toBe('Hi Sam, check REF-42.');
});
test('an open tailoring form cannot insert into another workspace', async () => {
  await appendTemplate(ticket, { text: '{reference}' });
  fields['tailor-0'].value = 'REF-42'; workspace = 'two'; await confirm();
  expect(inserted).toBeNull();
});
test('fully resolved templates show the customer details before insertion', async () => {
  expect(await appendTemplate(ticket, { text: 'Hi {name}' })).toBe(false);
  expect(inserted).toBeNull(); expect(modalBody).toContain('Hi Sam');
  await confirm(); expect(inserted.text).toBe('Hi Sam');
});
test('preview updates as the agent tailors the response', async () => {
  await appendTemplate(ticket, { text: 'Hi {name}, {reference}' });
  fields['tailor-0'].value = '<REF-42>'; fields['tailor-0'].onInput();
  expect(preview.textContent).toBe('Hi Sam, <REF-42>');
});

test('completed fields survive a same-ticket editor refresh', async () => {
  await appendTemplate(ticket, { text: 'Play {game} at {link}' });
  fields['tailor-0'].value = 'Example game';
  fields['tailor-1'] = { value: 'https://example.com' };
  host = { dispatchEvent() {} };
  await confirm();
  expect(inserted).toEqual({ id: 'T1', html: null, text: 'Play Example game at https://example.com' });
});

test('preview cannot insert after navigating away or changing session', async () => {
  for (const change of [() => { host = null; }, () => { jwt = 'another-session'; }]) {
    host = { dispatchEvent() {} }; jwt = 'test-session';
    await appendTemplate(ticket, { text: 'Hi {name}' });
    change(); await confirm();
    expect(inserted).toBeNull();
  }
});

test('a refresh during editor mounting keeps the preview available for retry', async () => {
  await appendTemplate(ticket, { text: 'Hi {name}' });
  mount = () => { host = { dispatchEvent() {} }; };
  await confirm();
  expect(inserted).toBeNull();
  expect(status.textContent).toContain('Your fields are still here');
  mount = null;
  await confirm();
  expect(inserted.text).toBe('Hi Sam');
});

test('confirmation waits for the editor and prevents duplicate insertion', async () => {
  await appendTemplate(ticket, { text: 'Hi {name}' });
  let ready;
  mount = () => new Promise(resolve => { ready = resolve; });
  const first = confirm();
  await confirm();
  expect(inserted).toBeNull();
  ready(); await first;
  expect(inserted.text).toBe('Hi Sam');
  expect(insertions).toBe(1);
});


test('pending insertion stops if the preview closes or session changes while mounting', async () => {
  for (const change of [() => { preview = null; }, () => { jwt = 'another-session'; }]) {
    preview = { textContent: '' }; jwt = 'test-session'; mount = null;
    await appendTemplate(ticket, { text: 'Hi {name}' });
    mount = change;
    await confirm();
    expect(inserted).toBeNull();
  }
});

test('editor mounting failures show feedback and allow retry', async () => {
  await appendTemplate(ticket, { text: 'Hi {name}' });
  mount = () => { throw new Error('Editor failed'); };
  await confirm();
  expect(inserted).toBeNull();
  expect(status.textContent).toContain('Check the reply draft before trying again');
  mount = null;
  await confirm();
  expect(inserted.text).toBe('Hi Sam');
});


test('insertion callback only runs after successful insertion', async () => {
  let confirmations = 0;
  await appendTemplate(ticket, {text:'Game: {game}'}, () => { confirmations++; });
  expect(confirmations).toBe(0);
  await confirm(); expect(confirmations).toBe(0);
  fields['tailor-0'].value = 'Example';
  mount = () => { throw Error('Unavailable'); };
  await confirm(); expect(confirmations).toBe(0);
  mount = null;
  await confirm(); expect(confirmations).toBe(1);
});
