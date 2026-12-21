import { test, expect, mock, beforeEach } from 'bun:test';

// A minimal page: one layer element holds whatever the preview last painted.
let html = '', allowed = true, layers = 0, focused = 0, keydown = null;
const session = { userId: 'agent-1' };
const store = new Map();
const elements = new Map();
const element = id => {
  if (!html.includes(`id="${id}"`)) return null;
  if (!elements.has(id)) elements.set(id, { id, checked: false, focus() {} });
  // (a repaint makes new elements, as innerHTML does in a browser)
  return elements.get(id);
};
globalThis.localStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
globalThis.document = {
  getElementById: id => element(id), activeElement: { isConnected: true, focus() { focused++; } }, body: { append() { layers++; } },
  addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture) keydown = fn; },
  removeEventListener: (type, fn) => { if (keydown === fn) keydown = null; },
  createElement: () => ({ remove() { html = ''; layers--; }, querySelectorAll: () => [],
    set innerHTML(value) { html = value; elements.clear(); }, get innerHTML() { return html; } }),
};
globalThis.window = { escHtml: s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])) };
const actions = {};
mock.module('../web/js/core/state.js', () => ({ SESSION: session }));
mock.module('../web/js/core/permissions.js', () => ({ can: () => allowed }));
mock.module('../web/js/core/event-delegation.js', () => ({ registerActions: map => Object.assign(actions, map) }));
const preview = await import('../web/js/ai/reply-preview.js');

const translated = { translation: 'Hola <b>Maria</b>', translationHtml: null, translatedTo: 'Spanish', replyLanguage: 'Spanish', builtIn: true, flagged: false };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let backs = 0;
const hooks = (extra = {}) => ({ writtenLanguage: 'English', improve: async () => ({ ...translated, translation: 'Hola Maria, mejorado', builtIn: false }),
  translateBack: async text => { backs++; return { translation: 'BACK ' + text }; }, ...extra });
const key = name => { let stopped = 0, prevented = 0; keydown({ key: name, stopPropagation() { stopped++; }, preventDefault() { prevented++; } }); return { stopped, prevented }; };
beforeEach(() => { session.userId = 'agent-1'; html = ''; allowed = true; layers = 0; focused = 0; backs = 0; keydown = null; store.clear(); elements.clear(); });

test('shows the translation and the translate-back, and Send returns it', async () => {
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(html).toContain('The customer will receive this (Spanish)');
  expect(html).toContain('Hola &lt;b&gt;Maria&lt;/b&gt;');            // shown as text, never as markup
  expect(html).toContain('Translated back into English');
  expect(html).toContain('BACK Hola &lt;b&gt;Maria&lt;/b&gt;');
  expect(html).toContain('No AI credit is used');
  expect(html).not.toContain('did not pass an automatic check');
  actions['replyPreview.send']();
  expect(await pending).toBe(translated);
  expect(html).toBe(''); expect(layers).toBe(0); expect(keydown).toBeNull();
  expect(focused).toBe(1);                                            // focus goes back where it was
  expect(preview.replyPreviewEnabled()).toBe(true);
});

test('previews the exact subject as text and preserves it when sending or improving the body', async () => {
  const subjectTranslation = { original: 'Account update', text: 'Actualización <cuenta>' };
  const result = { ...translated, subjectTranslation };
  const pending = preview.confirmTranslatedReply(result, hooks({ improve: async () => ({ ...result, translation: 'Mejorado' }) }));
  await tick();
  expect(html).toContain('id="reply-preview-subject">Actualización &lt;cuenta&gt;');
  await actions['replyPreview.improve'](); await tick();
  expect(html).toContain('Actualización &lt;cuenta&gt;');
  actions['replyPreview.send']();
  expect((await pending).subjectTranslation).toEqual(subjectTranslation);
});

test('mixed source languages use an accurate translation-back heading', async () => {
  const pending = preview.confirmTranslatedReply({ ...translated, subjectTranslation: { original: 'Account update', text: 'Cuenta' } },
    hooks({ writtenLanguage: 'Spanish', subjectWrittenLanguage: 'English', translateBack: async () => ({ translation: 'Subject (English): Account update\n\nMessage (Spanish): Hola' }) }));
  await tick();
  expect(html).toContain('Translated back for checking');
  expect(html).toContain('Subject (English): Account update');
  expect(html).not.toContain('Translated back into Spanish');
  actions['replyPreview.back']();
  expect(await pending).toBeNull();
});

test('Back to draft, Escape and sign-out send nothing, and no key reaches the app behind', async () => {
  const back = preview.confirmTranslatedReply(translated, hooks());
  await tick(); actions['replyPreview.back']();
  expect(await back).toBeNull();
  const closed = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(key('/')).toEqual({ stopped: 1, prevented: 0 });               // the search shortcut does not fire
  expect(key('k')).toEqual({ stopped: 1, prevented: 0 });
  expect(html).not.toBe('');
  expect(key('Escape')).toEqual({ stopped: 1, prevented: 1 });
  expect(await closed).toBeNull(); expect(layers).toBe(0);
  const signedOut = preview.confirmTranslatedReply(translated, hooks());
  await tick(); preview.closeReplyPreview();
  expect(await signedOut).toBeNull(); expect(html).toBe('');
  // A late click after it closed does nothing.
  actions['replyPreview.send']();
});

test('a flagged translation carries a warning, and a failed translate-back does not block sending', async () => {
  const pending = preview.confirmTranslatedReply({ ...translated, flagged: true }, hooks({ translateBack: async () => ({ error: 'down' }) }));
  await tick();
  expect(html).toContain('Check amounts, names and links');
  expect(html).toContain('Could not translate it back');
  expect(html).not.toContain('reply-preview-skip');                     // cannot be switched off for a flagged one
  actions['replyPreview.send']();
  expect((await pending).flagged).toBe(true);
});

test('Improve with AI replaces the translation; a refusal or a different language keeps the first one and its check', async () => {
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(html).toContain('Improve with AI');
  await actions['replyPreview.improve'](); await tick();
  expect(html).toContain('Hola Maria, mejorado');
  expect(html).toContain('BACK Hola Maria, mejorado');
  expect(html).toContain('Translated with AI.');
  expect(html).not.toContain('data-action="replyPreview.improve"');     // already the AI version
  actions['replyPreview.send']();
  expect((await pending).translation).toBe('Hola Maria, mejorado');

  for (const improve of [async () => { throw new Error('Not enough AI credit for this request.'); },
    async () => ({ ...translated, translatedTo: null, translation: 'Hello Maria' }),
    async () => ({ ...translated, translatedTo: 'French', translation: 'Bonjour Maria' })]) {
    backs = 0;
    const refused = preview.confirmTranslatedReply(translated, hooks({ improve }));
    await tick(); await actions['replyPreview.improve']();
    expect(html).toContain('The translation above is unchanged.');
    expect(html).toContain('Hola &lt;b&gt;Maria&lt;/b&gt;');
    expect(html).toContain('BACK Hola &lt;b&gt;Maria&lt;/b&gt;');     // the check of the first translation is still there
    expect(backs).toBe(1);
    actions['replyPreview.send']();
    expect(await refused).toBe(translated);
  }
});

test('a tick made while the translate-back is loading survives, and a flagged translate-back says so', async () => {
  let release;
  const pending = preview.confirmTranslatedReply(translated, hooks({ translateBack: () => new Promise(resolve => { release = resolve; }) }));
  await tick();
  expect(html).toContain('Translating back');
  element('reply-preview-skip').checked = true;
  release({ translation: 'BACK text', flagged: true }); await tick();
  expect(html).toContain('BACK text');
  expect(html).toContain('The translate-back itself did not pass an automatic check');
  expect(element('reply-preview-skip').checked).toBe(true);
  actions['replyPreview.send'](); await pending;
  expect(preview.replyPreviewEnabled()).toBe(false);
});

test('Improve with AI is hidden without the AI permission', async () => {
  allowed = false;
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  expect(html).not.toContain('Improve with AI');
  actions['replyPreview.back'](); await pending;
});

test('a pair not known to be supported can be checked manually without claiming to spend credit', async () => {
  // Also when the reply was translated for free but the language to check in is not known to be.
  const unknown = preview.confirmTranslatedReply(translated, hooks({ freeCheck: false }));
  await tick();
  expect(backs).toBe(0); expect(html).toContain('Translate back to check');
  actions['replyPreview.back'](); await unknown;
  // A manual check is not repeated by itself after Improve with AI.
  backs = 0;
  const paid = preview.confirmTranslatedReply(translated, hooks({ freeCheck: false }));
  await tick(); actions['replyPreview.check'](); await tick();
  expect(backs).toBe(1);
  await actions['replyPreview.improve'](); await tick();
  expect(backs).toBe(1);
  expect(html).toContain('Hola Maria, mejorado'); expect(html).toContain('Translate back to check');
  actions['replyPreview.back'](); await paid; backs = 0;
  const german = { ...translated, translatedTo: 'German', builtIn: false };
  const pending = preview.confirmTranslatedReply(german, hooks());
  await tick();
  expect(backs).toBe(0);
  expect(html).toContain('Translate back to check');
  expect(html).toContain('without AI credit');
  actions['replyPreview.check'](); await tick();
  expect(backs).toBe(1);
  expect(html).toContain('BACK Hola');
  actions['replyPreview.send']();
  expect(await pending).toBe(german);
});

test('"Don\'t show this again" skips later previews until switched back on, except for a flagged translation', async () => {
  const pending = preview.confirmTranslatedReply(translated, hooks());
  await tick();
  element('reply-preview-skip').checked = true;
  actions['replyPreview.send'](); await pending;
  expect(preview.replyPreviewEnabled()).toBe(false);
  // The choice belongs to this agent only.
  session.userId = 'agent-2'; expect(preview.replyPreviewEnabled()).toBe(true);
  session.userId = ''; expect(preview.replyPreviewEnabled()).toBe(true);
  session.userId = 'agent-1';
  html = '';
  expect(await preview.confirmTranslatedReply(translated, hooks())).toBe(translated);
  expect(html).toBe('');
  // A translation that failed a safety check is always shown.
  const flagged = preview.confirmTranslatedReply({ ...translated, flagged: true }, hooks());
  await tick();
  expect(html).toContain('Check amounts, names and links');
  actions['replyPreview.back'](); expect(await flagged).toBeNull();
  preview.setReplyPreviewEnabled(true);
  expect(preview.replyPreviewEnabled()).toBe(true);
  const plain = { ...translated, translatedTo: null };
  expect(await preview.confirmTranslatedReply(plain, hooks())).toBe(plain);
  expect(html).toBe('');
});
