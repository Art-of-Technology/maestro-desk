// Template rules: what "Save as template" swaps for placeholders when a reply
// is turned into a reusable template. Built in; no AI is used.
import { can } from '../core/permissions.js';
import { apiGet, apiPost, apiPut, getWorkspaceId } from '../core/api-client.js';
import { renderPage } from '../core/router.js';
import { showToast } from '../core/toast.js';
import { registerActions, registerChangeActions } from '../core/event-delegation.js';

const PAGE = 'template-rules';
const MAX_PHRASES = 200;
// Order and wording of the built-in details. Keys match the API's list.
const DETAILS = [
  ['name', 'Customer’s name', 'Maria (a surname becomes {last_name})'],
  ['ticket', 'Ticket number', 'TK-1042'],
  ['brand', 'Brand name', 'The customer’s brand, written as you write it'],
  ['agent', 'Agent’s name', 'A full name, or a first name signing off'],
  ['email', 'Email addresses', 'maria@example.com'],
  ['phone', 'Phone numbers', '+52 55 1234 5678'],
  ['username', 'Customer’s username', 'maria_88, exactly as stored'],
  ['link', 'Web links', 'https://example.com/page'],
  ['amount', 'Money amounts', '€50, 1,200.00 MXN, 500 pesos'],
  ['date', 'Dates', '12/03/2026, 5 March 2026'],
  ['reference', 'Reference numbers and codes', 'PAY-88213X, 1234567890'],
];
const RESERVED = new Set(DETAILS.map(([key]) => key));
// One brand's rules at a time; reloaded when the signed-in brand changes.
let state = { workspace: null, ready: false, loading: false, saving: false, error: null, settings: null, version: 0, test: null };

const onPage = () => document.body.dataset.currentPage === PAGE;
const rerender = () => { if (onPage()) renderPage(PAGE); };
const tidy = value => String(value || '').trim().replace(/\s+/g, ' ');

async function load(force = false) {
  const workspace = getWorkspaceId();
  if (!force && state.workspace === workspace && (state.ready || state.loading)) return;
  state = { workspace, ready: false, loading: true, saving: false, error: null, settings: null, version: 0, test: null };
  try {
    const result = await apiGet('/api/v1/template-rules');
    if (workspace !== getWorkspaceId()) return;
    state = { ...state, ready: true, loading: false, settings: result.settings, version: result.version || 0 };
  } catch (err) {
    if (workspace !== getWorkspaceId()) return;
    state = { ...state, loading: false, error: err?.message || 'Could not load the template rules. Try again.' };
  }
  rerender();
}

// Each change is saved at once, with the version this page loaded: the API
// refuses a save made from an older copy, so two admins cannot erase each
// other's changes. A failed save reloads what the brand has.
async function save(next, done) {
  if (!state.ready) return;
  // One save at a time. A second change is not dropped silently: the page is
  // put back to what is saved and the admin is asked to repeat it.
  if (state.saving) {
    showToast('The last change is still being saved. Make this one again in a moment.', 'info');
    rerender();
    return;
  }
  const workspace = getWorkspaceId();
  state.saving = true;
  try {
    const result = await apiPut('/api/v1/template-rules', { ...next, version: state.version });
    if (workspace !== getWorkspaceId()) return;
    state = { ...state, saving: false, settings: result.settings, version: result.version, test: null };
    if (done) showToast(done, 'success');
    rerender();
  } catch (err) {
    if (workspace !== getWorkspaceId()) return;
    state.saving = false;
    showToast(err?.message || 'Could not save this change. Try again.', 'error');
    await load(true);
  }
}

function testResultHtml(result) {
  if (!result) return '';
  if (result.error) return `<p class="report-note" role="alert">${window.escHtml(result.error)}</p>`;
  const changes = (result.segments || []).filter(s => typeof s.original === 'string');
  return `<div class="report-note" role="status">${changes.length
    ? `${changes.length} detail${changes.length === 1 ? '' : 's'} would be replaced: ${changes.map(s => `${window.escHtml(s.original)} becomes <code>${window.escHtml(s.placeholder)}</code>`).join('; ')}.`
    : 'Nothing in this text would be replaced.'}
    <pre class="template-rules-result">${window.escHtml(result.text)}</pre></div>`;
}

export function renderTemplateRules() {
  const title = '<div class="topbar"><h1 class="tb-title">Template rules</h1></div>';
  if (!can('admin.inboxes') || !can('tools.templates')) return `<div class="page ticket-status-settings">${title}<p class="report-note">Brand admin permission is required to manage template rules.</p></div>`;
  if (state.workspace !== getWorkspaceId() || (!state.ready && !state.error && !state.loading)) queueMicrotask(() => load());
  const ready = state.ready && state.workspace === getWorkspaceId();
  const s = ready ? state.settings : { disabled: [], keep: [], replace: [] };
  const esc = window.escHtml, attr = window.escAttr;
  return `<div class="page ticket-status-settings template-rules-page">${title}
    <div class="report-note">When someone chooses <strong>Save as template</strong> on a reply, these rules swap personal details for placeholders, so the template is safe to reuse. No AI is used. The person saving the template sees every swap and can keep the original for any of them.</div>
    ${state.error ? `<p class="report-note" role="alert">${esc(state.error)} <button class="btn btn-sm" data-action="templateRules.reload">Try again</button></p>`
      : !ready ? '<p class="report-note" role="status">Loading template rules…</p>' : `
    <h2 class="template-rules-heading">Details that are replaced</h2>
    <div class="status-settings-table" tabindex="0" role="region" aria-label="Details that are replaced"><table class="tbl"><thead><tr>
        <th scope="col">Detail</th><th scope="col">Example</th><th scope="col">Becomes</th><th scope="col" style="text-align:center">Replace</th>
      </tr></thead><tbody>${DETAILS.map(([key, label, example]) => `<tr>
        <td><strong>${label}</strong></td><td style="font-size:12px;color:var(--ink2)">${example}</td><td><code>{${key}}</code></td>
        <td style="text-align:center"><label class="toggle"><input type="checkbox" ${s.disabled.includes(key) ? '' : 'checked'} data-change-action="templateRules.toggle" data-detail="${key}" aria-label="Replace ${attr(label.toLowerCase())}"><span class="toggle-slider"></span></label></td>
      </tr>`).join('')}</tbody></table></div>
    <div class="report-note">Two different amounts, dates, links or references in one reply get their own placeholder (<code>{amount}</code>, <code>{amount_2}</code>), so each can be filled in separately.</div>

    <h2 class="template-rules-heading">Always keep</h2>
    <div class="report-note">Words, phrases or web addresses that are never replaced. A word or phrase is matched whole (<em>win</em> does not keep <em>Edwin</em>). A web address also covers every link that contains it: <code>spacecasino.com/games</code> keeps all game links.</div>
    <ul class="template-rules-list" aria-label="Always keep">${s.keep.map((phrase, index) => `<li><span>${esc(phrase)}</span>
      <button class="btn btn-sm btn-danger" data-action="templateRules.removeKeep" data-index="${index}" aria-label="Remove ${attr(phrase)}">Remove</button></li>`).join('') || '<li class="template-rules-empty">Nothing yet.</li>'}</ul>
    <div class="template-rules-add">
      <div class="form-row"><label class="form-label" for="template-rules-keep">Word, phrase or web address to keep</label><input class="form-input" id="template-rules-keep" maxlength="200" placeholder="e.g. Big Bass Splash"></div>
      <button class="btn btn-solid" data-action="templateRules.addKeep">Add</button>
    </div>

    <h2 class="template-rules-heading">Also replace</h2>
    <div class="report-note">Your own words or phrases to swap for a placeholder, such as a game name that changes from one customer to the next. Whole words only; capital letters do not matter.</div>
    <ul class="template-rules-list" aria-label="Also replace">${s.replace.map((rule, index) => `<li><span>${esc(rule.phrase)} becomes <code>{${esc(rule.placeholder)}}</code></span>
      <button class="btn btn-sm btn-danger" data-action="templateRules.removeReplace" data-index="${index}" aria-label="Remove ${attr(rule.phrase)}">Remove</button></li>`).join('') || '<li class="template-rules-empty">Nothing yet.</li>'}</ul>
    <div class="template-rules-add">
      <div class="form-row"><label class="form-label" for="template-rules-phrase">Word or phrase</label><input class="form-input" id="template-rules-phrase" maxlength="200" placeholder="e.g. Book of Dead"></div>
      <div class="form-row"><label class="form-label" for="template-rules-placeholder">Placeholder name</label><input class="form-input" id="template-rules-placeholder" maxlength="32" placeholder="e.g. game"></div>
      <button class="btn btn-solid" data-action="templateRules.addReplace">Add</button>
    </div>

    <h2 class="template-rules-heading">Try some text</h2>
    <div class="report-note">
      <div class="form-row"><label class="form-label" for="template-rules-test">Paste a reply to see what would be replaced. Details from a ticket (the customer’s name, the ticket number) are only known when saving from a real ticket.</label>
        <textarea class="form-input" id="template-rules-test" rows="5" maxlength="20000"></textarea></div>
      <button class="btn" data-action="templateRules.test">Test rules</button>
    </div><div id="template-rules-result">${testResultHtml(state.test)}</div>`}
  </div>`;
}

function addKeep() {
  const input = document.getElementById('template-rules-keep'), phrase = tidy(input?.value), s = state.settings;
  if (!s) return;
  if (phrase.length < 3) return showToast('Type at least three characters to keep.', 'error');
  if (s.keep.some(k => k.toLowerCase() === phrase.toLowerCase())) return showToast('That is already in the list.', 'info');
  if (s.keep.length >= MAX_PHRASES) return showToast(`The list holds up to ${MAX_PHRASES} entries. Remove one first.`, 'error');
  return save({ ...s, keep: [...s.keep, phrase] }, `"${phrase}" will be kept.`);
}

function addReplace() {
  const s = state.settings;
  if (!s) return;
  const phrase = tidy(document.getElementById('template-rules-phrase')?.value);
  const placeholder = tidy(document.getElementById('template-rules-placeholder')?.value).replace(/^\{|\}$/g, '').toLowerCase().replace(/[\s-]+/g, '_');
  if (phrase.length < 2) return showToast('Type the word or phrase to replace.', 'error');
  if (!/^[a-z][a-z0-9_]{0,29}$/.test(placeholder)) return showToast('Give the placeholder a short name in letters, such as game.', 'error');
  if (RESERVED.has(placeholder)) return showToast(`{${placeholder}} is a built-in placeholder. Choose another name, such as game.`, 'error');
  if (s.replace.some(r => r.phrase.toLowerCase() === phrase.toLowerCase())) return showToast('That phrase is already in the list.', 'info');
  if (s.replace.length >= MAX_PHRASES) return showToast(`The list holds up to ${MAX_PHRASES} entries. Remove one first.`, 'error');
  return save({ ...s, replace: [...s.replace, { phrase, placeholder }] }, `"${phrase}" will become {${placeholder}}.`);
}

async function test() {
  const workspace = getWorkspaceId();
  const text = document.getElementById('template-rules-test')?.value || '';
  let result;
  try { result = text.trim() ? await apiPost('/api/v1/template-rules/preview', { text }) : { error: 'Paste some text to test.' }; }
  catch (err) { result = { error: err?.message || 'Could not test the rules. Try again.' }; }
  if (workspace !== getWorkspaceId()) return;
  state.test = result;
  // Paint the result only, so the text the admin typed stays in the box.
  const host = document.getElementById('template-rules-result');
  if (host) host.innerHTML = testResultHtml(result);
}

registerActions({
  'templateRules.reload': () => load(true),
  'templateRules.addKeep': () => addKeep(),
  'templateRules.addReplace': () => addReplace(),
  'templateRules.removeKeep': ds => state.settings && save({ ...state.settings, keep: state.settings.keep.filter((_, i) => i !== Number(ds.index)) }),
  'templateRules.removeReplace': ds => state.settings && save({ ...state.settings, replace: state.settings.replace.filter((_, i) => i !== Number(ds.index)) }),
  'templateRules.test': () => test(),
});
registerChangeActions({
  'templateRules.toggle': (ds, el) => {
    const s = state.settings;
    if (!s) return;
    const disabled = s.disabled.filter(key => key !== ds.detail);
    if (!el.checked) disabled.push(ds.detail);
    return save({ ...s, disabled });
  },
});
