import { test, expect, mock, beforeEach } from 'bun:test';

let scope = 'user:workspace', answer = 'Spanish', failure = false, release, calls = 0;
const cacheOptions = [], requests = [];
const storage = new Map(), tickets = [], customers = [];
const localPreferences = new Map();
let localStorageUnavailable = false;
globalThis.localStorage = {
  getItem(key) { if (localStorageUnavailable) throw Error('Storage unavailable'); return localPreferences.get(key) ?? null; },
  setItem(key, value) { if (localStorageUnavailable) throw Error('Storage unavailable'); localPreferences.set(key, value); },
};
globalThis.sessionStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) };
const labels = new Map();
globalThis.document = { getElementById: id => labels.get(id) };
mock.module('../web/js/core/data.js', () => ({ TICKETS: tickets, CUSTOMERS: customers }));
mock.module('../web/js/core/state.js', () => ({ CURRENT_TICKET: null }));
mock.module('../web/js/tickets/detail.js', () => ({ openTicket() {} }));
mock.module('../web/js/core/modal.js', () => ({ showModal() {} }));
mock.module('../web/js/core/event-delegation.js', () => ({ registerActions() {} }));
const request = async body => {
  calls++; requests.push(body);
  if (release) await new Promise(resolve => { release = resolve; });
  if (typeof failure === 'function' ? failure(body) : failure) throw new Error('Provider unavailable');
  return { text: body.action === 'detect_language' ? (typeof answer === 'function' ? answer(body) : answer) : 'Texto traducido' };
};
mock.module('../web/js/ai/client.js', () => ({ callClaude: request }));
mock.module('../web/js/ai/translation-cache.js', () => ({ translationScope: () => scope, messageTranslationRequest: (_key, _scope, _format, options) => { cacheOptions.push(options); return request; } }));
mock.module('../web/js/ai/formatted-translation.js', () => ({ translateFormatted: async (html, lang, req) => {
  await req({ action:'translate' });
  return { translation: 'Texto traducido', translationHtml: html.replace('Hello', 'Hola') };
} }));
const previews = []; let previewAnswer = result => result;
mock.module('../web/js/ai/reply-preview.js', () => ({ confirmTranslatedReply: async (result, hooks) => { previews.push({ result, hooks }); return previewAnswer(result, hooks); } }));
const tx = await import('../web/js/ai/translate.js');
const fixture = () => ({ id:'T1', _uuid:'ticket-1', _detailLoaded:true, msgs:[{ _uuid:'m1',r:'customer',t:'Necesito ayuda con mi cuenta' }] });
beforeEach(() => { scope='user:workspace'; answer='Spanish'; failure=false; release=null; calls=0; cacheOptions.length=0; requests.length=0; storage.clear(); localPreferences.clear(); localStorageUnavailable=false; tickets.length=0; customers.length=0; labels.clear(); });

test('conversation view survives ticket recreation and remembers Original independently per ticket', async () => {
  const t = fixture(); tickets.push(t);
  await tx.toggleThreadTranslate(t.id, true);
  const reopened = fixture(); tx.initialiseConversationView(reopened);
  expect(reopened.translateThread).toBe(true);
  const other = { ...fixture(), id: 'T2', _uuid: 'ticket-2' }; tx.initialiseConversationView(other);
  expect(other.translateThread).not.toBe(true);
  await tx.toggleThreadTranslate(t.id, false);
  const original = fixture(); tx.initialiseConversationView(original);
  expect(original.translateThread).toBe(false);
  expect([...localPreferences.values()]).toEqual(['original']);
});

test('conversation choices are isolated across agents, workspaces and signed-out state', async () => {
  const t = fixture(); tickets.push(t); await tx.toggleThreadTranslate(t.id, true);
  for (const otherScope of ['other-agent:workspace', 'user:other-workspace', null]) {
    scope = otherScope; tx.initialiseConversationView(t);
    expect(t.translateThread).toBe(false);
    scope = 'user:workspace'; tx.initialiseConversationView(t);
    expect(t.translateThread).toBe(true);
  }
});

test('unavailable or malformed browser storage does not break the conversation toggle', async () => {
  const t = fixture(); tickets.push(t); localStorageUnavailable = true;
  await tx.toggleThreadTranslate(t.id, true); tx.initialiseConversationView(t);
  expect(t.translateThread).toBe(true);
  await tx.toggleThreadTranslate(t.id, false); tx.initialiseConversationView(t);
  expect(t.translateThread).toBe(false);
  localStorageUnavailable = false;
  localPreferences.set(t.conversationViewKey, 'invalid');
  const reopened = fixture(); tx.initialiseConversationView(reopened);
  expect(reopened.translateThread).not.toBe(true);
});

test('restored translated view uses the current reading language', async () => {
  const t = fixture(); tickets.push(t); await tx.toggleThreadTranslate(t.id, true);
  const reopened = fixture(); tickets[0] = reopened;
  try {
    tx.setAgentPreferredLang('Finnish'); tx.initialiseConversationView(reopened);
    tx.ensureConversationTranslation(reopened); await tx.detectAndTranslateThread(reopened.id);
    expect(reopened.msgs[0].translatedFor).toBe('Finnish');
  } finally { tx.setAgentPreferredLang('English'); }
});

test('first outbound subject is previewed, translated back and retained when improving the body', async () => {
  answer = 'English'; previewAnswer = result => result;
  const ticket = { subject: 'Account update', msgs: [{ r: 'note', t: 'Internal only' }], autoTranslateReplies: true, customerLanguageManual: true, detectedCustomerLang: 'Spanish' };
  const result = await tx.prepareAndConfirmCustomerReply(ticket, 'Thank you for contacting our support team.', null);
  expect(result.subjectTranslation).toEqual({ original: 'Account update', text: 'Texto traducido' });
  expect(requests.find(r => r.action === 'translate' && r.messages?.[0]?.content === 'Account update').sourceLanguage).toBe('English');
  const hooks = previews.at(-1).hooks;
  expect((await hooks.translateBack(result.translation, 'Spanish')).translation).toContain('Subject: Texto traducido');
  expect((await hooks.improve()).subjectTranslation).toEqual(result.subjectTranslation);
  previewAnswer = () => null;
  expect(await tx.prepareAndConfirmCustomerReply(ticket, 'Thank you for contacting our support team.', null)).toBeNull();
  previewAnswer = result => result;
  const existing = await tx.prepareAndConfirmCustomerReply({ ...ticket, msgs: [{ r: 'customer', t: 'Hola' }] }, 'Thank you for contacting our support team.', null);
  expect(existing.subjectTranslation).toBeUndefined();
});

test('an English subject and already-Spanish body are checked in their separate source languages', async () => {
  answer = body => body.messages[0].content === 'Account update' ? 'English' : 'Spanish';
  previewAnswer = result => result;
  const ticket = { subject: 'Account update', msgs: [], autoTranslateReplies: true, customerLanguageManual: true, detectedCustomerLang: 'Spanish' };
  const result = await tx.prepareAndConfirmCustomerReply(ticket, 'Gracias por ponerse en contacto con nosotros.', null);
  expect(result.subjectWrittenLanguage).toBe('English');
  const hooks = previews.at(-1).hooks;
  expect(hooks.writtenLanguage).toBe('Spanish');
  expect(hooks.subjectWrittenLanguage).toBe('English');
  const checked = await hooks.translateBack(result.translation, 'Spanish');
  expect(checked.translation).toContain('Subject (English): Texto traducido');
  expect(checked.translation).toContain('Message (Spanish):');
  expect(requests.at(-1).sourceLanguage).toBe('Spanish');
  expect(requests.at(-1).targetLanguage).toBe('English');
});

test('subject-only tickets translate, reuse results, and invalidate edited subjects and scope', async () => {
  const t = { ...fixture(), subject: 'Necesito ayuda', msgs: [] }; tickets.push(t);
  await tx.toggleThreadTranslate(t.id, true);
  expect(tx.hasSubjectTranslation(t)).toBe(true);
  expect(t.subject).toBe('Necesito ayuda');
  expect(calls).toBe(2);
  tx.toggleThreadTranslate(t.id, false);
  await tx.toggleThreadTranslate(t.id, true);
  expect(calls).toBe(2);
  t.subject = 'Otro asunto';
  expect(tx.hasSubjectTranslation(t)).toBe(false);
  tx.ensureConversationTranslation(t);
  await tx.detectAndTranslateThread(t.id);
  expect(tx.hasSubjectTranslation(t)).toBe(true);
  expect(calls).toBe(4);
  expect(tx.hasSubjectTranslation(t, 'German')).toBe(false);
  scope = 'other-workspace';
  expect(tx.hasSubjectTranslation(t)).toBe(false);
});

test('same-language subjects skip generation and empty subjects skip requests', async () => {
  const t = { ...fixture(), subject: 'Account help', msgs: [] }; tickets.push(t); answer = 'English';
  await tx.toggleThreadTranslate(t.id, true);
  expect(tx.hasSubjectTranslation(t)).toBe(true);
  expect(t.subjectTranslation.translation).toBe(t.subject);
  expect(calls).toBe(1);
  t.subject = '';
  await tx.toggleThreadTranslate(t.id, true);
  expect(calls).toBe(1);
  expect(tx.hasSubjectTranslation({})).toBe(false);
});

test('failed subjects and older messages do not block the rest or new incoming messages', async () => {
  const t = { ...fixture(), subject: 'Asunto', msgs: [
    { _uuid: 'old-failure', r: 'customer', t: 'Fallo' },
    { _uuid: 'old-success', r: 'customer', t: 'Hola' },
  ] }; tickets.push(t);
  failure = body => ['Asunto', 'Fallo'].includes(body.messages?.[0]?.content);
  await tx.toggleThreadTranslate(t.id, true);
  expect(tx.hasMessageTranslation(t.msgs[1])).toBe(true);
  expect(tx.messageTranslationError(t, t.msgs[0], 0)).toContain('Provider unavailable');
  const afterFailure = calls;
  tx.ensureConversationTranslation(t);
  await Promise.resolve();
  expect(calls).toBe(afterFailure);
  // Live refresh replaces the message objects; failures still wait for Retry.
  t.msgs = t.msgs.map(({ _uuid, r, t }) => ({ _uuid, r, t }));
  t.msgs.push({ _uuid: 'incoming', r: 'customer', t: 'Nuevo mensaje' });
  tx.ensureConversationTranslation(t);
  await tx.detectAndTranslateThread(t.id);
  expect(tx.hasMessageTranslation(t.msgs[2])).toBe(true);
  expect(requests.filter(r => r.messages?.[0]?.content === 'Fallo')).toHaveLength(1);
  expect(t.translationError).toContain('Provider unavailable');
  failure = false;
  await tx.toggleThreadTranslate(t.id, true);
  expect(t.msgs.every(m => tx.hasMessageTranslation(m))).toBe(true);
  expect(tx.hasSubjectTranslation(t)).toBe(true);
  expect(t.translationError).toBeNull();
  expect(requests.every(r => r.engine !== 'ai')).toBe(true);
});

test('edited failed messages and a changed workspace can translate without retrying old failures', async () => {
  const t = fixture(); tickets.push(t); failure = true;
  await tx.toggleThreadTranslate(t.id, true);
  failure = false; t.msgs[0].t = 'Texto corregido';
  tx.ensureConversationTranslation(t); await tx.detectAndTranslateThread(t.id);
  expect(tx.hasMessageTranslation(t.msgs[0])).toBe(true);
  expect(t.translationError).toBeNull();
  failure = true; t.msgs[0].t = 'Otro texto';
  tx.ensureConversationTranslation(t); await tx.detectAndTranslateThread(t.id);
  scope = 'another:workspace'; failure = false;
  tx.ensureConversationTranslation(t); await tx.detectAndTranslateThread(t.id);
  expect(tx.hasMessageTranslation(t.msgs[0])).toBe(true);
  expect(t.translationError).toBeNull();
});

test('Original stops queued translations, including after a pending failure', async () => {
  const t = fixture(); t.msgs.push({ _uuid: 'later', r: 'customer', t: 'Mas tarde' }); tickets.push(t);
  failure = true; release = true;
  const task = tx.toggleThreadTranslate(t.id, true);
  await Promise.resolve();
  tx.toggleThreadTranslate(t.id, false);
  const resume = release; release = null; resume(); await task;
  expect(calls).toBe(1);
  expect(t.translationError).toBeNull();
  expect(t.msgs[1].translation).toBeUndefined();
});

test('restoring failed text and removing failed messages update the notice without requests', async () => {
  const t = fixture(); tickets.push(t); failure = true;
  const original = t.msgs[0].t;
  await tx.toggleThreadTranslate(t.id, true);
  failure = false; t.msgs[0].t = 'Texto corregido';
  await tx.detectAndTranslateThread(t.id);
  expect(t.translationError).toBeNull();
  const before = calls; t.msgs[0].t = original;
  tx.ensureConversationTranslation(t); await Promise.resolve();
  expect(calls).toBe(before);
  expect(t.translationError).toContain('Provider unavailable');
  t.msgs = []; tx.ensureConversationTranslation(t);
  expect(t.translationError).toBeNull();
  expect(calls).toBe(before);
});

test('a failure in one reading language does not block another language', async () => {
  const t = fixture(); tickets.push(t); failure = true;
  await tx.toggleThreadTranslate(t.id, true);
  try {
    failure = false; tx.setAgentPreferredLang('Finnish');
    tx.ensureConversationTranslation(t); await tx.detectAndTranslateThread(t.id);
    expect(tx.hasMessageTranslation(t.msgs[0], 'Finnish')).toBe(true);
    expect(t.translationError).toBeNull();
  } finally { tx.setAgentPreferredLang('English'); }
});

test('default is enabled and detection updates visible labels without opening controls', async () => {
  const t=fixture(); labels.set('customer-language-T1',{}); labels.set('reply-language-T1',{});
  const task=tx.ensureCustomerLanguage(t);
  expect(t.autoTranslateReplies).toBe(true);
  expect(labels.get('customer-language-T1').textContent).toContain('Detecting');
  await task;
  expect(labels.get('customer-language-T1').textContent).toBe('Customer language: Spanish · Detected automatically');
  expect(labels.get('reply-language-T1').textContent).toBe('Reply language: Spanish');
  await tx.ensureCustomerLanguage(t); expect(calls).toBe(1);
});
test('latest customer message is used and quoted email is excluded', async () => {
  const t=fixture(); t.msgs.push({r:'agent',t:'English'}, {r:'customer',t:'Bonjour à vous\nOn Tuesday someone wrote:\nHola'}, {r:'note',t:'German'});
  expect(tx.latestCustomerText(t).text).toBe('Bonjour à vous');
  answer='French'; await tx.ensureCustomerLanguage(t); expect(t.detectedCustomerLang).toBe('French');
  t.msgs.push({r:'customer',t:'Guten Morgen zusammen'}); answer='German';
  await tx.ensureCustomerLanguage(t); expect(t.detectedCustomerLang).toBe('German');
});
test('manual choice wins over delayed detection and survives a new ticket object', async () => {
  const t=fixture(); tickets.push(t); release=true;
  const task=tx.ensureCustomerLanguage(t); await Promise.resolve();
  tx.setCustomerLanguage('T1','French'); release(); await task; release=null;
  expect(t.detectedCustomerLang).toBe('French');
  expect(tx.customerLanguageStatus(t)).toContain('Selected manually');
  const refreshed=fixture(); tx.initialiseReplyLanguage(refreshed); expect(refreshed.detectedCustomerLang).toBe('French');
  scope='different:user'; const other=fixture(); tx.initialiseReplyLanguage(other); expect(other.detectedCustomerLang).toBeUndefined();
  tx.initialiseReplyLanguage(t); expect(t.detectedCustomerLang).toBeNull(); expect(t.customerLanguageManual).toBe(false);
});
test('unknown language and detection failure keep sending blocked without a retry loop', async () => {
  for(const unavailable of [false,true]) {
    const t=fixture(); answer='Unknown'; failure=unavailable;
    await tx.ensureCustomerLanguage(t);
    expect(tx.customerLanguageStatus(t)).toContain(unavailable ? 'Detection failed' : 'Unknown');
    const before=calls; await tx.ensureCustomerLanguage(t); expect(calls).toBe(before);
    await expect(tx.prepareCustomerReply(t,'Hello','<p>Hello</p>')).rejects.toThrow('Choose the customer language');
  }
});
test('Retry requests a fresh result and ordinary detection waits for it', async () => {
  const t=fixture(); tickets.push(t); answer='Unknown';
  await tx.ensureCustomerLanguage(t);
  release=true; answer='English';
  const retry=tx.retryCustomerLanguage(t.id); await Promise.resolve();
  const ordinary=tx.ensureCustomerLanguage(t);
  expect(tx.customerLanguageStatus(t)).toContain('Detecting');
  expect(cacheOptions.at(-1)).toEqual({refresh:true});
  release(); expect(await retry).toBe('English'); expect(await ordinary).toBe('English');
  expect(calls).toBe(2);
});
test('Retry recovers from failure and clears the visible error', async () => {
  const t=fixture(); tickets.push(t); failure=true;
  await tx.ensureCustomerLanguage(t); expect(t.customerLanguageError).toBe(true);
  expect(t.customerLanguageErrorMessage).toBeTruthy();
  failure=false; await tx.retryCustomerLanguage(t.id);
  expect(t.customerLanguageError).toBe(false); expect(tx.customerLanguageStatus(t)).toContain('Spanish');
  expect(t.customerLanguageErrorMessage).toBeNull();
});
test('a superseded detection cannot overwrite a newer retry', async () => {
  const t=fixture(); tickets.push(t); release=true;
  const old=tx.ensureCustomerLanguage(t); await Promise.resolve(); const finishOld=release;
  release=null; answer='English'; await tx.retryCustomerLanguage(t.id);
  answer='Spanish'; finishOld(); await old;
  expect(t.detectedCustomerLang).toBe('English');
});
test('manual selection stays in control during Retry', async () => {
  const t=fixture(); tickets.push(t); release=true;
  const retry=tx.retryCustomerLanguage(t.id); await Promise.resolve();
  tx.setCustomerLanguage(t.id,'French'); release(); await retry;
  expect(t.detectedCustomerLang).toBe('French'); expect(t.customerLanguageError).toBe(false);
});
test('translation errors stop sending, formatting is kept, and already-target text skips translation', async () => {
  const t=fixture(); tickets.push(t); tx.initialiseReplyLanguage(t); tx.setCustomerLanguage('T1','Spanish');
  answer='English';
  const result=await tx.prepareCustomerReply(t,'Hello','<p><strong>Hello</strong></p>');
  expect(result.translationHtml).toBe('<p><strong>Hola</strong></p>'); expect(result.translatedTo).toBe('Spanish');
  answer='Spanish'; calls=0;
  expect((await tx.prepareCustomerReply(t,'Hola','<p>Hola</p>')).translatedTo).toBeNull(); expect(calls).toBe(1);
  answer='English'; failure=true;
  await expect(tx.prepareCustomerReply(t,'Hello',null)).rejects.toThrow();
  tx.toggleAutoTranslateReplies('T1',false); calls=0;
  failure=false;
  const untranslated=await tx.prepareCustomerReply(t,'Hello','<p>Hello</p>');
  expect(untranslated.translation).toBe('Hello'); expect(untranslated.replyLanguage).toBe('English'); expect(calls).toBe(1);
});
test('late detection cannot cross workspaces', async () => {
  const t=fixture(); release=true;
  const task=tx.ensureCustomerLanguage(t); await Promise.resolve(); scope='other'; release(); await task;
  expect(t.detectedCustomerLang).toBeNull();
});
test('as-written replies detect the branding language and still send when it cannot be judged', async () => {
  const t=fixture(); tickets.push(t); tx.initialiseReplyLanguage(t); tx.toggleAutoTranslateReplies('T1',false);
  let res=await tx.prepareCustomerReply(t,'Hello','<p>Hello</p>');
  expect(calls).toBe(1); expect(res.translation).toBe('Hello'); expect(res.replyLanguage).toBe('Spanish');
  tx.setCustomerLanguage('T1','Spanish'); failure=true;
  // Too short to judge: sent as written with no language label, so the
  // sender is asked to confirm it and the email wrapper is not translated.
  answer='Unknown'; failure=false;
  res=await tx.prepareCustomerReply(t,'Ok','<p>Ok</p>');
  expect(res.translation).toBe('Ok'); expect(res.translatedTo).toBeNull(); expect(res.replyLanguage).toBeNull();
  calls=1; failure=true;
  // A failed check keeps the draft and says so, without blaming AI credit.
  await expect(tx.prepareCustomerReply(t,'Hello','<p>Hello</p>')).rejects.toThrow('Could not check the reply language');
  expect(calls).toBe(2);
});

test('manual language choice closes the popover and restores focus', () => {
  const t=fixture(); tickets.push(t);
  let focused=false;
  const menu={open:true};
  labels.set('ticket-page-T1',{querySelector: selector => selector.endsWith('summary') ? {focus(){focused=true;}} : menu});
  tx.setCustomerLanguage('T1','French');
  expect(menu.open).toBe(false); expect(focused).toBe(true);
  expect(t.detectedCustomerLang).toBe('French');
});

test('attachment-only replies still supply the selected language for email branding', async () => {
  const t=fixture(); tickets.push(t);tx.setCustomerLanguage('T1','French');
  const result=await tx.prepareCustomerReply(t,'','<p><img src="cid:attachment"></p>');
  expect(result.replyLanguage).toBe('French'); expect(result.translationHtml).toContain('cid:attachment');
  expect(calls).toBe(0);
});

test('subject-only tickets are detected and changing subject invalidates the result', async () => {
  const t={...fixture(), subject:'Necesito ayuda con mi cuenta',msgs:[]};
  await tx.ensureCustomerLanguage(t);
  expect(t.detectedCustomerLang).toBe('Spanish');
  expect(requests[0].messages[0].content).toContain(t.subject);
  t.subject='Je ne peux pas accéder à mon compte'; answer='French';
  await tx.ensureCustomerLanguage(t); expect(calls).toBe(2); expect(t.detectedCustomerLang).toBe('French');
});
test('subject and substantive body share the bounded sample with body precedence', async () => {
  const t=fixture(); t.subject='English subject '.repeat(50); t.msgs[0].t += ' texto'.repeat(150);
  await tx.ensureCustomerLanguage(t);
  expect(requests[0].messages[0].content).toContain('Subject: English subject');
  expect(requests[0].messages[0].content).toContain('Body: Necesito ayuda');
  expect(requests[0].messages[0].content.length).toBeLessThanOrEqual(600);
  // The server judges the language itself, so no AI instructions are sent.
  expect(requests[0].system).toBeUndefined();
});
test('empty subject and body stay unknown without a request', async () => {
  const t={...fixture(),subject:'  ',msgs:[]};
  expect(await tx.ensureCustomerLanguage(t)).toBeNull(); expect(calls).toBe(0);
});

test('agent-started tickets use the customer profile instead of guessing from the subject', async () => {
  customers.push({ id:'M1', jurisdiction:'MX', preferredLanguage:'' });
  const t={...fixture(), customerId:'M1', subject:'Account update', msgs:[{ _uuid:'a1', r:'agent', t:'Hello' }]};
  expect(await tx.ensureCustomerLanguage(t)).toBe('Spanish'); expect(calls).toBe(0);
  expect(tx.customerLanguageStatus(t)).toBe('Customer language: Spanish · Suggested from jurisdiction MX');
  expect(tx.outgoingLanguageStatus(t)).toBe('Reply language: Spanish');
  answer='English'; const sent=await tx.prepareCustomerReply(t,'Hello');
  expect(sent.translatedTo).toBe('Spanish');
  customers[0].preferredLanguage='German';
  expect(await tx.ensureCustomerLanguage(t)).toBe('German');
  expect(tx.customerLanguageStatus(t)).toContain('Suggested from saved customer language');
});
test('a jurisdiction that arrives later fills the suggestion, and unknown markets still need a choice', async () => {
  customers.push({ id:'M1', jurisdiction:'', preferredLanguage:'' });
  const t={...fixture(), customerId:'M1', subject:'', msgs:[]};
  expect(await tx.ensureCustomerLanguage(t)).toBeNull();
  customers[0].jurisdiction='Canada';
  expect(await tx.ensureCustomerLanguage(t)).toBeNull();
  expect(tx.customerLanguageStatus(t)).toContain('Unknown');
  customers[0].jurisdiction='MX';
  expect(await tx.ensureCustomerLanguage(t)).toBe('Spanish');
});
test('a profile language arriving mid-check reaches a sender already waiting on that check', async () => {
  customers.push({ id:'M1', jurisdiction:'', preferredLanguage:'' });
  const t={...fixture(), customerId:'M1', subject:'Account update', msgs:[]}; answer='English';
  release=true; const waiting=tx.ensureCustomerLanguage(t); await Promise.resolve(); const finish=release;
  customers[0].jurisdiction='MX';
  expect(await tx.ensureCustomerLanguage(t)).toBe('Spanish');
  release=null; finish();
  expect(await waiting).toBe('Spanish'); expect(t.detectedCustomerLang).toBe('Spanish');
  expect(t.detectingCustomerLanguage).toBe(false);
});
test('customer wording always beats the profile, even when detection has no answer', async () => {
  customers.push({ id:'M1', jurisdiction:'MX', preferredLanguage:'' });
  const t={...fixture(), customerId:'M1'}; answer='French';
  expect(await tx.ensureCustomerLanguage(t)).toBe('French');
  expect(tx.customerLanguageStatus(t)).toContain('Detected automatically');
  t.msgs[0].t='ok'; answer='unknown';
  expect(await tx.ensureCustomerLanguage(t)).toBeNull();
  expect(tx.customerLanguageStatus(t)).toContain('Unknown');
  const before=calls; customers[0].jurisdiction='CL'; customers[0].preferredLanguage='German';
  expect(await tx.ensureCustomerLanguage(t)).toBeNull(); expect(calls).toBe(before);
  t.msgs[0].t='ok?'; failure=true;
  expect(await tx.ensureCustomerLanguage(t)).toBeNull();
  expect(tx.customerLanguageStatus(t)).toContain('Detection failed');
  tickets.push(t); tx.setCustomerLanguage('T1','Italian');
  expect(tx.customerLanguageStatus(t)).toContain('Selected manually');
});

test('a translated reply is checked by the agent before sending, and plain sends skip the check', async () => {
  const t=fixture(); tickets.push(t); tx.initialiseReplyLanguage(t); tx.setCustomerLanguage('T1','Spanish');
  answer='English'; previews.length=0; requests.length=0; previewAnswer = result => result;
  const sent=await tx.prepareAndConfirmCustomerReply(t,'Hello',null);
  expect(sent.translatedTo).toBe('Spanish'); expect(previews).toHaveLength(1);
  expect(previews[0].hooks.writtenLanguage).toBe('English');
  expect(previews[0].hooks.freeCheck).toBe(false);                      // this fixture translated with AI
  // The server is told both languages, so it can translate without the AI provider.
  const translate=requests.find(r => r.action==='translate');
  expect(translate.targetLanguage).toBe('Spanish'); expect(translate.sourceLanguage).toBe('English'); expect(translate.engine).toBeUndefined();
  // Translating back for the check goes the other way.
  requests.length=0;
  await previews[0].hooks.translateBack('Texto traducido','Spanish');
  expect(requests[0].targetLanguage).toBe('English'); expect(requests[0].sourceLanguage).toBe('Spanish');
  // Improve with AI asks for the provider on purpose, and only translates:
  // the languages are not detected again.
  requests.length=0;
  expect((await previews[0].hooks.improve()).translatedTo).toBe('Spanish');
  expect(requests.map(r => r.action)).toEqual(['translate']);
  expect(requests[0].engine).toBe('ai'); expect(requests[0].targetLanguage).toBe('Spanish');
  // A message longer than the language sample states no source, so the server reads all of it.
  requests.length=0;
  await tx.translateText('Hola. '.repeat(120),'English',request,{source:'Spanish'});
  expect(requests[0].sourceLanguage).toBe('Spanish');
  const long={ _uuid:'m-long', r:'customer', t:'Hello there. '.repeat(60)+'Necesito ayuda.' };
  const ticket=fixture(); ticket.msgs=[long]; ticket.translateThread=true; tickets.length=0; tickets.push(ticket);
  answer='Spanish'; requests.length=0;
  await tx.detectAndTranslateThread(ticket.id);
  const threadRequest=requests.find(r => r.action==='translate');
  expect(threadRequest.targetLanguage).toBe('English'); expect(threadRequest.sourceLanguage).toBeUndefined(); tickets.length=0; tickets.push(t);
  answer='English';
  // Back to draft: nothing to send.
  previewAnswer = () => null;
  expect(await tx.prepareAndConfirmCustomerReply(t,'Hello',null)).toBeNull();
  // Already in the customer's language, or sent as written: no preview.
  previews.length=0; answer='Spanish';
  expect((await tx.prepareAndConfirmCustomerReply(t,'Hola',null)).translatedTo).toBeNull();
  tx.toggleAutoTranslateReplies('T1',false);
  expect((await tx.prepareAndConfirmCustomerReply(t,'Hello',null)).translatedTo).toBeNull();
  expect(previews).toHaveLength(0);
  // A failed translation still stops the send, before any preview.
  tx.toggleAutoTranslateReplies('T1',true); answer='English'; failure=true;
  await expect(tx.prepareAndConfirmCustomerReply(t,'Hello',null)).rejects.toThrow();
  expect(previews).toHaveLength(0);
});
