import { test, expect, mock, beforeEach } from 'bun:test';

// A minimal page: one layer element holds whatever the preview last painted.
let html = '', allowed = true, layers = 0, focused = 0;
const store = new Map();
const elements = new Map();
const element = id => {
  if (!html.includes(`id="${id}"`)) return null;
  if (!elements.has(id)) elements.set(id, { id, checked: false, textContent: '', innerHTML: '', setAttribute() {} });
  return elements.get(id);
};
globalThis.localStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
let keydown = null;
globalThis.document = {
  getElementById: id => element(id), activeElement: { isConnected: true, focus() { focused++; } }, body: { append() { layers++; } },
  createElement: () => ({ addEventListener: (_type, fn) => { keydown = fn; }, remove() { html = ''; layers--; },
    set innerHTML(value) { html = value; elements.clear(); }, get innerHTML() { return html; } }),
};
globalThis.window = { escHtml: s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])) };
const actions = {};
mock.module('../web/js/core/permissions.js', () => ({ can: () => allowed }));
mock.module('../web/js/core/event-delegation.js', () => ({ registerActions: map => Object.assign(actions, map) }));
const preview = await import('../web/js/ai/reply-preview.js');

const translated = { translation: 'Hola <b>Maria</b>', translationHtml: null, translatedTo: 'Spanish', replyLanguage: 'Spanish', builtIn: true, flagged: false };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const hooks = (extra = {}) => ({ writtenLanguage: 'English', improve: async () => ({ ...translated, translation: 'Hola Maria, mejorado', builtIn: false }),
  translateBack: async text => ({ translation: 'BACK ' + text }), ...extra });
beforeEach(() => { html = ''; allowed = true; layers = 0; focused = 0; store.clear(); elements.clear(); });

test('shows the translation and the translate-back, and Send returns it', async () => {
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(html).toContain('The customer will receive this (Spanish)');
  expect(html).toContain('Hola &lt;b&gt;Maria&lt;/b&gt;');            // shown as text, never as markup
  expect(html).toContain('Translated back into English');
  expect(element('reply-preview-back').textContent).toBe('BACK Hola <b>Maria</b>');
  expect(html).toContain('No AI credit is used');
  expect(html).not.toContain('did not pass an automatic check');
  actions['replyPreview.send']();
  expect(await pending).toBe(translated);
  expect(html).toBe(''); expect(layers).toBe(0);
  expect(focused).toBe(1);                                            // focus goes back where it was
  expect(preview.replyPreviewEnabled()).toBe(true);
});

test('Back to draft and Escape send nothing', async () => {
  const back = preview.confirmTranslatedReply(translated, hooks());
  await tick(); actions['replyPreview.back']();
  expect(await back).toBeNull();
  const closed = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  let stopped = 0;
  keydown({ key: 'a', preventDefault() { stopped++; }, stopPropagation() {} });
  keydown({ key: 'Escape', preventDefault() { stopped++; }, stopPropagation() {} });
  expect(await closed).toBeNull(); expect(stopped).toBe(1); expect(layers).toBe(0);
  // A late click after it closed does nothing.
  actions['replyPreview.send']();
});

test('a flagged translation carries a warning, and a failed translate-back does not block sending', async () => {
  const pending = preview.confirmTranslatedReply({ ...translated, flagged: true }, hooks({ translateBack: async () => ({ error: 'down' }) }));
  await tick();
  expect(html).toContain('Check amounts and names');
  expect(element('reply-preview-back').innerHTML).toContain('Could not translate it back');
  actions['replyPreview.send']();
  expect((await pending).flagged).toBe(true);
});

test('Improve with AI replaces the translation; a refusal keeps the first one', async () => {
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(html).toContain('Improve with AI');
  await actions['replyPreview.improve'](); await tick();
  expect(html).toContain('Hola Maria, mejorado');
  expect(html).toContain('Translated with AI.');
  expect(html).not.toContain('data-action="replyPreview.improve"');     // already the AI version
  actions['replyPreview.send']();
  expect((await pending).translation).toBe('Hola Maria, mejorado');

  const refused = preview.confirmTranslatedReply(translated, hooks({ improve: async () => { throw new Error('Not enough AI credit for this request.'); } }));
  await tick(); await actions['replyPreview.improve']();
  expect(element('reply-preview-back').textContent).toBe('Not enough AI credit for this request.');
  actions['replyPreview.send']();
  expect(await refused).toBe(translated);
});

test('Improve with AI is hidden without the AI permission', async () => {
  allowed = false;
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(html).not.toContain('Improve with AI');
  actions['replyPreview.back'](); await pending;
});

test('"Don\'t show this again" skips later previews until switched back on, and untranslated replies never preview', async () => {
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  element('reply-preview-skip').checked = true;
  actions['replyPreview.send'](); await pending;
  expect(preview.replyPreviewEnabled()).toBe(false);
  html = '';
  expect(await preview.confirmTranslatedReply(translated, hooks())).toBe(translated);
  expect(html).toBe('');
  preview.setReplyPreviewEnabled(true);
  expect(preview.replyPreviewEnabled()).toBe(true);
  const plain = { ...translated, translatedTo: null };
  expect(await preview.confirmTranslatedReply(plain, hooks())).toBe(plain);
  expect(html).toBe('');
});
