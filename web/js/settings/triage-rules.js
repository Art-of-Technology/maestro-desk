// Keyword triage rules: set a new ticket's category, raise its priority and add
// tags from words in the subject and first message. Built in; no AI is used.
import { CATEGORIES, TAG_LIBRARY } from '../core/data.js';
import { can } from '../core/permissions.js';
import { apiGet, apiPost, apiPatch, apiDelete, getWorkspaceId, getJwt } from '../core/api-client.js';
import { renderPage } from '../core/router.js';
import { showModal, closeModal } from '../core/modal.js';
import { showToast } from '../core/toast.js';
import { registerActions, registerChangeActions } from '../core/event-delegation.js';

const PAGE = 'triage-rules';
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const MAX_TAGS = 3;
// One brand's rules at a time; reloaded when the signed-in brand changes.
let state = { workspace: null, ready: false, error: null, rules: [], test: null };

const onPage = () => document.body.dataset.currentPage === PAGE;
const rerender = () => { if (onPage()) renderPage(PAGE); };
const label = key => key ? key[0].toUpperCase() + key.slice(1) : '';
const categoryLabel = key => CATEGORIES.find(c => c.key === key)?.label || key;

async function load(force = false) {
  const workspace = getWorkspaceId();
  if (!force && state.workspace === workspace && (state.ready || state.loading)) return;
  state = { workspace, ready: false, loading: true, error: null, rules: [], test: null };
  try {
    const result = await apiGet('/api/v1/triage-rules');
    if (workspace !== getWorkspaceId()) return;
    state = { ...state, ready: true, loading: false, rules: result.triage_rules || [] };
  } catch (err) {
    if (workspace !== getWorkspaceId()) return;
    state = { ...state, loading: false, error: err?.message || 'Could not load triage rules. Try again.' };
  }
  rerender();
}

function setsSummary(rule) {
  const parts = [];
  if (rule.set_category_key) parts.push(`Category: ${window.escHtml(categoryLabel(rule.set_category_key))}`);
  if (rule.set_priority_key) parts.push(`Priority at least: ${window.escHtml(label(rule.set_priority_key))}`);
  if (rule.add_tags?.length) parts.push(`Tags: ${rule.add_tags.map(window.escHtml).join(', ')}`);
  return parts.join('<br>') || '—';
}

function testResultHtml(result) {
  if (!result) return '';
  if (result.error) return `<p class="report-note" role="alert">${window.escHtml(result.error)}</p>`;
  if (!result.matched.length) return '<p class="report-note" role="status">No rule matches this text.</p>';
  const applied = [result.category_key && `category ${window.escHtml(categoryLabel(result.category_key))}`,
    result.priority_key && `priority raised to ${window.escHtml(label(result.priority_key))}`,
    result.tags.length && `tags ${result.tags.map(window.escHtml).join(', ')}`].filter(Boolean);
  return `<div class="report-note" role="status">Matches: ${result.matched.map(m =>
    `${window.escHtml(m.name)}${m.status === 'inactive' ? ' (switched off, would not apply)' : ''}`).join('; ')}.<br>
    ${applied.length ? `A new ticket with this text would get: ${applied.join('; ')}.`
      : result.matched.some(m => m.status === 'active') ? 'Nothing would change on a new ticket: the rules that are switched on would not raise its priority, set a category or add a tag.'
      : 'Nothing would change on a new ticket: the matching rules are switched off.'}</div>`;
}

export function renderTriageRules() {
  if (!can('admin.inboxes')) return '<div class="page ticket-status-settings"><div class="topbar"><h1 class="tb-title">Triage rules</h1></div><p class="report-note">Brand admin permission is required to manage triage rules.</p></div>';
  if (state.workspace !== getWorkspaceId() || (!state.ready && !state.error && !state.loading)) queueMicrotask(() => load());
  const ready = state.ready && state.workspace === getWorkspaceId();
  const rows = ready ? state.rules.map((r, i) => `<tr>
      <td style="white-space:nowrap">
        <button class="btn btn-sm" data-action="triageRules.move" data-id="${window.escAttr(r.id)}" data-step="-1" aria-label="Move ${window.escAttr(r.name)} up" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="btn btn-sm" data-action="triageRules.move" data-id="${window.escAttr(r.id)}" data-step="1" aria-label="Move ${window.escAttr(r.name)} down" ${i === state.rules.length - 1 ? 'disabled' : ''}>↓</button>
      </td>
      <td><strong>${window.escHtml(r.name)}</strong></td>
      <td style="font-size:12px;color:var(--ink2);overflow-wrap:anywhere">${r.keywords.map(window.escHtml).join(', ')}</td>
      <td style="font-size:12px;color:var(--ink2)">${setsSummary(r)}</td>
      <td style="font-family:'DM Mono',monospace;font-size:12px">${Number(r.match_count) || 0}</td>
      <td style="text-align:center"><label class="toggle"><input type="checkbox" ${r.status === 'active' ? 'checked' : ''} data-change-action="triageRules.toggle" data-id="${window.escAttr(r.id)}" aria-label="${window.escAttr(r.name)} active"><span class="toggle-slider"></span></label></td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn btn-sm" data-action="triageRules.edit" data-id="${window.escAttr(r.id)}">Edit</button>
        <button class="btn btn-sm btn-danger" data-action="triageRules.delete" data-id="${window.escAttr(r.id)}">Delete</button>
      </td></tr>`).join('') : '';
  return `<div class="page ticket-status-settings"><div class="topbar"><h1 class="tb-title">Triage rules</h1>
      <div class="status-settings-actions">
        <button class="btn" data-action="triageRules.starter" ${ready ? '' : 'disabled'}>Add starter rules</button>
        <button class="btn btn-solid" data-action="triageRules.new" ${ready ? '' : 'disabled'}>New rule</button>
      </div></div>
    <div class="report-note">When a new ticket arrives, these rules look for your keywords in its subject and first message. A matching rule can set the category (only if the ticket has none), raise the priority (never lower it) and add tags. Rules run from top to bottom; the first one that sets a category wins. No AI is used, so rules work without AI credit. For a ticket an agent creates by hand, only the subject is checked.</div>
    ${state.error ? `<p class="report-note" role="alert">${window.escHtml(state.error)} <button class="btn btn-sm" data-action="triageRules.reload">Try again</button></p>`
      : !ready ? '<p class="report-note" role="status">Loading triage rules…</p>'
      : `<div class="status-settings-table" tabindex="0" role="region" aria-label="Triage rules"><table class="tbl"><thead><tr>
          <th scope="col">Order</th><th scope="col">Rule</th><th scope="col">Keywords</th><th scope="col">Sets</th><th scope="col">Matches</th><th scope="col" style="text-align:center">Active</th><th scope="col" style="text-align:right">Actions</th>
        </tr></thead><tbody>${rows}</tbody></table>
        ${state.rules.length ? '' : '<p class="report-note">No rules yet. Add the starter rules to begin with a set for iGaming support (they are added switched off), or create your own.</p>'}</div>
        <div class="report-note"><strong>Try some text</strong>
          <div class="form-row"><label class="form-label" for="triage-test-subject">Subject</label><input class="form-input" id="triage-test-subject" maxlength="1000"></div>
          <div class="form-row"><label class="form-label" for="triage-test-body">Message</label><textarea class="form-input" id="triage-test-body" rows="3" maxlength="20000"></textarea></div>
          <button class="btn" data-action="triageRules.test">Test rules</button>
        </div><div id="triage-test-result">${testResultHtml(state.test)}</div>`}
  </div>`;
}

function formBody(rule) {
  const categories = CATEGORIES.filter(c => c.is_active !== false || c.key === rule?.set_category_key);
  const tags = [...new Set([...(rule?.add_tags || []), ...TAG_LIBRARY.map(t => t.tag)])];
  return `
    <div class="form-row"><label class="form-label" for="triage-name">Rule name</label><input class="form-input" id="triage-name" maxlength="200" value="${window.escAttr(rule?.name || '')}" placeholder="e.g. Withdrawals"></div>
    <div class="form-row"><label class="form-label" for="triage-keywords">Keywords or phrases, one per line</label>
      <textarea class="form-input" id="triage-keywords" rows="6" placeholder="withdrawal&#10;cash out&#10;payout">${window.escHtml((rule?.keywords || []).join('\n'))}</textarea>
      <p style="font-size:11px;color:var(--ink3);margin-top:4px">Whole words only: "bet" will not match "better". Capital letters and accents do not matter. Add each language your customers write in.</p></div>
    <div class="form-row"><label class="form-label" for="triage-category">Set category (only when the ticket has none)</label>
      <select class="form-input" id="triage-category"><option value="">Do not set</option>${categories.map(c => `<option value="${window.escAttr(c.key)}" ${c.key === rule?.set_category_key ? 'selected' : ''}>${window.escHtml(c.label || c.key)}</option>`).join('')}</select></div>
    <div class="form-row"><label class="form-label" for="triage-priority">Raise priority to at least</label>
      <select class="form-input" id="triage-priority"><option value="">Do not change</option>${PRIORITIES.map(p => `<option value="${p}" ${p === rule?.set_priority_key ? 'selected' : ''}>${label(p)}</option>`).join('')}</select></div>
    <fieldset class="status-reasons"><legend>Add tags (up to ${MAX_TAGS})</legend>
      ${tags.length ? tags.map(tag => `<label class="auth-check"><input type="checkbox" name="triage-tag" value="${window.escAttr(tag)}" ${rule?.add_tags?.includes(tag) ? 'checked' : ''}> ${window.escHtml(tag)}</label>`).join('') : '<p>This brand has no tags yet. Create tags in Settings first.</p>'}</fieldset>
    <p id="triage-error" role="alert"></p>`;
}

function edit(id) {
  if (!can('admin.inboxes')) return;
  const rule = id ? state.rules.find(r => r.id === id) : null;
  if (id && !rule) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  let busy = false;
  showModal(rule ? 'Edit triage rule' : 'New triage rule', formBody(rule), async () => {
    if (busy || workspace !== getWorkspaceId() || jwt !== getJwt()) return;
    const error = document.getElementById('triage-error');
    const name = document.getElementById('triage-name').value.trim();
    const keywords = [...new Set(document.getElementById('triage-keywords').value.split('\n').map(k => k.trim().replace(/\s+/g, ' ')).filter(Boolean))];
    const add_tags = [...document.querySelectorAll('input[name="triage-tag"]:checked')].map(el => el.value);
    const body = { name, keywords, set_category_key: document.getElementById('triage-category').value || null,
      set_priority_key: document.getElementById('triage-priority').value || null, add_tags };
    const problem = !name ? 'Enter a rule name.'
      : !keywords.length ? 'Add at least one keyword.'
      : keywords.length > 50 ? 'A rule can have up to 50 keywords.'
      : keywords.some(k => k.length < 2 || k.length > 80) ? 'Each keyword must be between 2 and 80 characters.'
      : add_tags.length > MAX_TAGS ? `Choose up to ${MAX_TAGS} tags.`
      : !body.set_category_key && !body.set_priority_key && !add_tags.length ? 'Choose a category, a priority or a tag for this rule to set.' : '';
    if (problem) { error.textContent = problem; return; }
    busy = true;
    try {
      if (rule) await apiPatch(`/api/v1/triage-rules/${rule.id}`, body);
      else await apiPost('/api/v1/triage-rules', body);
      if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
      closeModal(); showToast('Triage rule saved.', 'success'); await load(true);
    } catch (err) {
      if (error.isConnected) error.textContent = err?.message || 'Could not save this rule. Try again.';
    } finally { busy = false; }
  }, 'Save rule', true);
  document.getElementById('triage-name')?.focus();
}

async function run(work, failure) {
  const workspace = getWorkspaceId();
  try { await work(); }
  catch (err) { if (workspace === getWorkspaceId()) showToast(err?.message || failure, 'error'); }
  if (workspace === getWorkspaceId()) await load(true);
}

function remove(id) {
  const rule = state.rules.find(r => r.id === id);
  if (!rule) return;
  showModal('Delete triage rule', `<p>Delete the rule "${window.escHtml(rule.name)}"? Tickets it has already changed stay as they are.</p>`, async () => {
    closeModal();
    await run(() => apiDelete(`/api/v1/triage-rules/${rule.id}`), 'Could not delete this rule. Try again.');
  }, 'Delete rule');
}

function move(id, step) {
  const ids = state.rules.map(r => r.id), from = ids.indexOf(id), to = from + step;
  if (from < 0 || to < 0 || to >= ids.length) return;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  return run(() => apiPost('/api/v1/triage-rules/reorder', { ids }), 'Could not change the order. Try again.');
}

async function test() {
  const workspace = getWorkspaceId();
  const subject = document.getElementById('triage-test-subject')?.value || '', body = document.getElementById('triage-test-body')?.value || '';
  let result;
  try { result = subject.trim() || body.trim() ? await apiPost('/api/v1/triage-rules/test', { subject, body }) : { error: 'Type a subject or message to test.' }; }
  catch (err) { result = { error: err?.message || 'Could not test the rules. Try again.' }; }
  if (workspace !== getWorkspaceId()) return;
  state.test = result;
  // Paint the result only, so the text the admin typed stays in the boxes.
  const host = document.getElementById('triage-test-result');
  if (host) host.innerHTML = testResultHtml(result);
}

registerActions({
  'triageRules.new': () => edit(),
  'triageRules.edit': ds => edit(ds.id),
  'triageRules.delete': ds => remove(ds.id),
  'triageRules.move': ds => move(ds.id, Number(ds.step)),
  'triageRules.reload': () => load(true),
  'triageRules.test': () => test(),
  'triageRules.starter': () => run(async () => {
    const result = await apiPost('/api/v1/triage-rules/starter', {});
    const added = result.triage_rules?.length || 0;
    showToast(added ? `${added} starter rule${added === 1 ? '' : 's'} added, switched off. Review each one before switching it on.` : 'The starter rules are already in your list.', added ? 'success' : 'info');
  }, 'Could not add the starter rules. Try again.'),
});
registerChangeActions({
  'triageRules.toggle': (ds, el) => run(() => apiPatch(`/api/v1/triage-rules/${ds.id}`, { status: el.checked ? 'active' : 'inactive' }), 'Could not update this rule. Try again.'),
});
