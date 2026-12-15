import { can } from '../core/permissions.js';
import { statusChoice, selectedStatus, statusSelectOptions, loadStatusOptions, statusOptionsState } from './status-options.js';
// ─── Macros ──────────────────────────────────────────────────────────────────
// A macro is an agent-triggered, ordered sequence of mutations applied to a
// single ticket (or each ticket in a bulk selection). Steps run through the
// existing single-ticket mutators where possible so audit logging, SLA refresh,
// CSAT triggers, etc all stay correct.
//
// External reaches (interim, via window): isAdmin, escHtml, escAttr — still
// in app.js. changeTicketStatus, changeTicketPriority, changeTicketAgent,
// addTicketTag, openTicket, showModal / closeModal (core/modal.js), navTo
// (core/keybindings.js) and insertMacro (tickets/detail.js) are direct ES
// imports.
//
// No window-bridge namespace: the inline on*= handlers are delegated as
// macros.* actions (bottom of file). showMacroPanel / showApplyMacroModal
// stay exported (detail.js imports them as td.macroPanel / td.macroModal);
// MACROS (data) is imported by list.js; renderMacros by the router. The
// mutators run via the actions and are module-internal.
//
// insertMacro lives in tickets/detail.js which imports showMacroPanel /
// showApplyMacroModal back from here — a cycle, fine because the binding is
// only used inside the action closure (deferred), not at module-eval time.
//
// logTicketEvent is imported from core/activity-log.js since that's already
// extracted.

import { CATEGORIES, TAG_LIBRARY, AGENTS, CANNED_RESPONSES, MACROS, TICKETS, mapMacro } from '../core/data.js';
import { CURRENT_TICKET, MACRO_FILTER_QUERY, SESSION, TICKET_SELECTED_IDS, setMacroFilterQuery, setComposeTabValue } from '../core/state.js';
import { renderPage } from '../core/router.js';
import { logTicketEvent } from '../core/activity-log.js';
import { showModal, closeModal } from '../core/modal.js';
import { navTo } from '../core/keybindings.js';
import { insertMacro, openTicket, onComposeInput, changeTicketStatus, changeTicketPriority, changeTicketAgent, addTicketTag } from './detail.js';
import { apiGet, apiPost, apiPut, apiDelete, getJwt, getWorkspaceId } from '../core/api-client.js';
import { changeTicketCategory, ticketCategoryKey } from './category.js';
import { showToast } from '../core/toast.js';
import { appendTemplate } from './template-content.js';
import { arrangeTemplatesForTicket, filterTemplates, templateCategories, templateCategory } from './template-search.js';
import { templateFavourites, templateKey, favouriteButton, favouriteStatus, loadTemplateFavourites } from './template-favourites.js';
import {
  registerActions, registerChangeActions,
  registerInputActions,
} from '../core/event-delegation.js';

export { MACROS } from '../core/data.js';

function macNextId() {
  const max = Math.max(0, ...MACROS.map(m => parseInt((m.id||'').split('-')[1] || '0', 10)));
  return `MAC-${String(max + 1).padStart(3, '0')}`;
}

const MAC_ACTION_KINDS = [
  { kind:'status',   label:'Set status',     hint:'an available brand status (closing requires a reason)' },
  { kind:'priority', label:'Set priority',   hint:'urgent / high / normal / low' },
  { kind:'assign',   label:'Assign to',      hint:'agent name (or "unassign")' },
  { kind:'tag',      label:'Add tag',        hint:'choose an available tag' },
  { kind:'category', label:'Set category', hint:'choose a ticket category' },
  { kind:'reply',    label:'Insert reply',   hint:'response template' },
  { kind:'note',     label:'Add internal note', hint:'note text' },
];

function macActionSummary(a) {
  if (a.kind === 'status')   return `→ status <strong>${window.escHtml(statusChoice(a.value)?.label || a.value)}</strong>`;
  if (a.kind === 'priority') return `→ priority <strong>${window.escHtml(a.value)}</strong>`;
  if (a.kind === 'assign')   return a.value === 'unassign' ? '→ unassign' : `→ assign to <strong>${window.escHtml(a.value)}</strong>`;
  if (a.kind === 'tag')      return `+ tag <strong>${window.escHtml(a.value)}</strong>`;
  if (a.kind === 'category') return `→ category <strong>${window.escHtml(a.value ? CATEGORIES.find(c => c.key === a.value)?.label || a.value : 'Uncategorised')}</strong>`;
  if (a.kind === 'reply') {
    const tpl = CANNED_RESPONSES.find(r => (r._uuid || r.id) === a.templateId);
    return `+ reply <strong>${window.escHtml(tpl ? tpl.name : a.templateId)}</strong>`;
  }
  if (a.kind === 'note') {
    const txt = String(a.text || '');
    const preview = txt.length > 40 ? txt.slice(0, 40) + '…' : txt;
    return `+ note <em style="color:var(--ink3)">"${window.escHtml(preview)}"</em>`;
  }
  return window.escHtml(a.kind);
}

// Picker for inserting a CANNED_RESPONSES entry into the compose box of
// ticket `id`. Rows carry data-action="macros.insert"; the handler calls
// insertMacro (from detail.js). Labels go through escAttr/escHtml on the way in.
let templateInsertTarget = null;
export function showMacroPanel(id, onInsert = null) {
  templateInsertTarget = { id, onInsert, workspace: getWorkspaceId(), jwt: getJwt() };
  const trigger = document.activeElement;
  void loadTemplateFavourites();
  showModal('Response templates', `
    <div class="template-filters">
      <label>Search templates<input type="search" class="form-input" id="template-picker-search" placeholder="Name, category, or reply text" autocomplete="off"></label>
      <label>Category<select class="form-input" id="template-picker-category" aria-label="Category">
        <option value="">All categories</option>
        ${templateCategories(CANNED_RESPONSES).map(cat => `<option value="${window.escAttr(cat)}">${window.escHtml(cat)}</option>`).join('')}
      </select></label>
    </div>
    <p class="template-picker-hint">Use ↑ ↓ to choose, Enter to preview, Esc to close. Review customer details before inserting.</p>
    <p id="template-picker-count" role="status"></p>
    <div id="template-picker-favourite-status"></div>
    <div id="template-picker-results"></div>`, null, null);
  const modal = document.querySelector('#modal-container .modal');
  modal.classList.add('template-picker');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Response templates');
  modal.querySelector('.modal-close').outerHTML = '<button type="button" class="modal-close" data-action="modal.close" aria-label="Close templates">×</button>';
  const search = modal.querySelector('#template-picker-search');
  const category = modal.querySelector('#template-picker-category');
  const results = modal.querySelector('#template-picker-results');
  // What this ticket is about, read once when the picker opens. A new ticket
  // that is still being written has no conversation, so nothing is suggested.
  const ticket = TICKETS.find(t => t.id === id);
  const lastCustomerMessage = (ticket?.msgs || []).findLast(m => m.r === 'customer' && String(m.t || '').trim());
  const ticketContext = { language: ticket?.detectedCustomerLang || null,
    text: ticket ? `${ticket.subject || ''} ${String(lastCustomerMessage?.t || '').slice(0, 4000)}` : '' };
  const render = () => {
    const focused = results.contains(document.activeElement) ? document.activeElement : null;
    const key = focused?.dataset.templateKey || focused?.dataset.templateId;
    const state = templateFavourites();
    // Suggestions are for browsing; once the agent searches, their words decide.
    const arranged = arrangeTemplatesForTicket(filterTemplates(CANNED_RESPONSES, search.value, category.value),
      search.value.trim() ? { language: ticketContext.language } : ticketContext);
    const flags = new Map(arranged.map(row => [row.template, row]));
    const matches = arranged.map(row => row.template)
      .sort((a, b) => Number(state.pins.has(templateKey(b))) - Number(state.pins.has(templateKey(a))));
    modal.querySelector('#template-picker-count').textContent = `${matches.length} of ${CANNED_RESPONSES.length} templates`;
    modal.querySelector('#template-picker-favourite-status').innerHTML = favouriteStatus();
    results.innerHTML = matches.length ? matches.map(r => `<div class="template-result-row"><button type="button" class="macro-item template-result" data-action="macros.insert" data-id="${window.escAttr(id)}" data-template-id="${window.escAttr(templateKey(r))}">
      <strong title="${window.escAttr(r.name)}">${window.escHtml(r.name)}</strong>
      <span class="template-result-category">${state.pins.has(templateKey(r)) ? 'Favourite · ' : ''}${flags.get(r).suggested ? 'Suggested · ' : ''}${window.escHtml(templateCategory(r))}${r.language ? ` · ${window.escHtml(r.language)}` : ''}</span>
      <span class="template-result-preview">${window.escHtml((r.text || '').replace(/\s+/g, ' ').slice(0, 160))}</span>
    </button>${favouriteButton(r)}</div>`).join('') : `<p class="template-picker-empty">${CANNED_RESPONSES.length ? 'No templates match. Try another search or category.' : 'No response templates yet. Ask an admin to add one.'}</p>`;
    if (focused) {
      const buttons = [...results.querySelectorAll('button')];
      const pin = buttons.find(button => button.dataset.templateKey === key && !button.disabled);
      const response = buttons.find(button => button.dataset.templateId === key);
      (focused.dataset.templateKey ? pin || response : response)?.focus();
    }
  };
  search.addEventListener('input', render);
  category.addEventListener('change', render);
  modal.closest('.modal-bg').addEventListener('click', event => {
    if (event.target.closest('[data-action]')?.dataset.action === 'modal.close') trigger?.focus();
  });
  modal.addEventListener('keydown', event => {
    if (event.isComposing) return;
    const buttons = [...results.querySelectorAll('.template-result')];
    const index = buttons.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
      trigger?.focus();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && (event.target === search || index >= 0)) {
      event.preventDefault();
      const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1) : index + (event.key === 'ArrowDown' ? 1 : -1);
      if (next < 0 || next >= buttons.length) search.focus();
      else buttons[next].focus();
    } else if (event.key === 'Enter' && event.target === search) {
      event.preventDefault();
      buttons[0]?.click();
    } else if (event.key === 'Tab') {
      const controls = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)')];
      if (event.shiftKey && event.target === controls[0]) {
        event.preventDefault(); controls.at(-1).focus();
      } else if (!event.shiftKey && event.target === controls.at(-1)) {
        event.preventDefault(); controls[0].focus();
      }
    }
  });
  render();
  search.focus();
}

globalThis.window?.addEventListener?.('respovia:template-favourites', () => {
  document.getElementById('template-picker-search')?.dispatchEvent(new Event('input'));
});

async function runMacro(macroId, ticketId) {
  const macro = MACROS.find(m => m.id === macroId);
  const t = TICKETS.find(x => x.id === ticketId);
  if (!macro || !t) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  const active = () => workspace === getWorkspaceId() && jwt === getJwt() && TICKETS.includes(t);
  if (t.mergedInto) { alert(`${ticketId} is a merged duplicate. Open ${t.mergedInto} to apply macros.`); return; }
  if ((macro.actions || []).some(a => a.kind === 'reply' && !CANNED_RESPONSES.some(r => (r._uuid || r.id) === a.templateId))) {
    alert('A reply template is no longer available. Edit the macro before applying it.'); return;
  }
  if ((macro.actions || []).some(a => a.kind === 'assign' && a.value !== 'unassign' && !AGENTS.some(ag => ag.name === a.value))) {
    alert('An assigned agent is no longer available. Edit the macro before applying it.'); return;
  }
  if ((macro.actions || []).some(a => a.kind === 'status')) {
    await loadStatusOptions(true);
    if (!active()) return;
    if (!statusOptionsState().ready || macro.actions.some(a => a.kind === 'status' && (!statusChoice(a.value)?.is_active || statusChoice(a.value)?.base_key === 'closed'))) {
      alert('A ticket status is unavailable. Refresh statuses or edit this macro before applying it.'); return;
    }
  }
  const categorySteps = (macro.actions || []).filter(a => a.kind === 'category');
  if (categorySteps.length) {
    let categories = CATEGORIES;
    if (jwt) {
      try { categories = (await apiGet('/api/v1/categories')).categories; }
      catch { alert('Could not check ticket categories. Try applying the macro again.'); return; }
      if (!active()) return;
    }
    if (!Array.isArray(categories) || categorySteps.some(a => a.value && !categories.some(c => c.key === a.value && c.is_active))) {
      alert('A ticket category is unavailable. Edit the macro before applying it.'); return;
    }
  }
  const replies = [];
  for (const a of macro.actions || []) {
    if (!active()) return;
    if (a.kind === 'status' && a.value)   await changeTicketStatus(ticketId, a.value);
    else if (a.kind === 'priority' && a.value) await changeTicketPriority(ticketId, a.value);
    else if (a.kind === 'assign') {
      if (a.value === 'unassign') await changeTicketAgent(ticketId, '');
      else if (a.value) await changeTicketAgent(ticketId, a.value);
    }
    else if (a.kind === 'category') await changeTicketCategory(ticketId, a.value);
    else if (a.kind === 'tag' && a.value) await addTicketTag(ticketId, a.value);
    else if (a.kind === 'reply' && a.templateId) {
      const tpl = CANNED_RESPONSES.find(r => (r._uuid || r.id) === a.templateId);
      if (tpl) {
        replies.push(tpl);
      }
    }
    else if (a.kind === 'note' && a.text) {
      if (t._uuid) {
        try { await apiPost(`/api/v1/tickets/${t._uuid}/messages`, { role: 'note', body: a.text }); }
        catch (err) { alert(`Couldn't save macro note: ${err.message}`); return; }
        if (!active()) return;
        t._detailLoaded = false;
      }
      t.msgs = t.msgs || [];
      t.msgs.push({
        from: SESSION?.name || 'Agent', r:'note',
        t: a.text,
        ts: new Date().toLocaleTimeString('en-GB', { hour:'2-digit', minute:'2-digit' }),
      });
    }
    // The shared ticket editors report their own failures. Stop here instead
    // of applying later steps or recording a successful macro usage.
    if (!active()) return;
    if (a.kind === 'status' && selectedStatus(t) !== a.value) return;
    if (a.kind === 'priority' && t.priority !== a.value) return;
    if (a.kind === 'category' && ticketCategoryKey(t) !== (a.value || null)) return;
    if (a.kind === 'tag' && !t.tags?.includes(a.value)) return;
    if (a.kind === 'assign' && (t.agent || '') !== (a.value === 'unassign' ? '' : a.value)) return;
  }
  if (macro._uuid) {
    try {
      const { macro: usage } = await apiPost('/api/v1/macros/' + macro._uuid + '/use', {});
      if (!active()) return;
      macro.usageCount = usage.usage_count; macro.lastUsed = String(usage.last_used_at).slice(0, 10);
    } catch (err) { alert('Macro steps completed, but usage could not be saved: ' + err.message); }
  } else {
    macro.usageCount = (macro.usageCount || 0) + 1;
    macro.lastUsed = new Date().toISOString().slice(0, 10);
  }
  if (!active()) return;
  logTicketEvent(ticketId, 'system', `Macro applied: ${macro.name}`);
  if (CURRENT_TICKET === ticketId) {
    if (replies.length) setComposeTabValue('reply');
    openTicket(ticketId);
    if (replies.length) {
      const combined = {
        text: replies.map(r => r.text || '').join('\n\n'),
        html: replies.map(r => r.html || `<p>${window.escHtml(r.text || '').replace(/\n/g, '<br>')}</p>`).join(''),
      };
      if (await appendTemplate(t, combined, () => showToast('Reply draft inserted. Review it before sending.', 'success'))) onComposeInput(ticketId);
    }
  }
}

async function bulkRunMacro(macroId) {
  if (!macroId || TICKET_SELECTED_IDS.size === 0) return;
  if (MACROS.find(m => m.id === macroId)?.actions.some(a => a.kind === 'reply')) {
    alert('Open each ticket to apply this macro and review its reply before sending.'); return;
  }
  const workspace = getWorkspaceId(), jwt = getJwt();
  const ids = [...TICKET_SELECTED_IDS];
  for (const id of ids) {
    if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
    await runMacro(macroId, id);
  }
  if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
  TICKET_SELECTED_IDS.clear();
  renderPage('tickets');
}

let macroApplyTarget = null;

export function showApplyMacroModal(ticketId, onApply = null) {
  macroApplyTarget = { ticketId, onApply, workspace: getWorkspaceId(), jwt: getJwt() };
  if (MACROS.length === 0) {
    showModal('Apply macro', '<div style="color:var(--ink3);font-size:12px;text-align:center;padding:18px 0">No macros defined yet. Create one in <span class="link" data-action="macros.gotoManage">Config → Macros</span>.</div>', null, null);
    return;
  }
  const items = MACROS.map(m => `
    <button type="button" class="macro-item" data-action="macros.runAndClose" data-macro-id="${window.escAttr(m.id)}" data-ticket-id="${window.escAttr(ticketId)}" style="width:100%;text-align:left;padding:10px 12px;border:1px solid var(--rule);border-radius:var(--r);background:var(--off2);margin-bottom:6px">
      <span style="display:flex;align-items:center;gap:10px;margin-bottom:4px">
        <span style="font-size:14px">${window.escHtml(m.icon || '⚡')}</span>
        <span style="font-size:13px;font-weight:600;color:var(--ink)">${window.escHtml(m.name)}</span>
        <span style="margin-left:auto;font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3)">${window.escHtml(m.id)}</span>
      </span>
      <span style="display:block;font-size:11px;color:var(--ink2);line-height:1.5">${(m.actions || []).map(macActionSummary).join('<span style="color:var(--ink3)"> · </span>')}</span>
    </button>`).join('');
  showModal('Apply macro', `
    <div style="font-size:12px;color:var(--ink3);margin-bottom:12px;line-height:1.5">Each step runs in order. Reply text is staged in the composer for review before sending.</div>
    <div style="max-height:380px;overflow-y:auto">${items}</div>
  `, null, null);
}

function macStepRow(a, i) {
  const esc = s => window.escAttr(s || '');
  const valueInput = (() => {
    if (a.kind === 'status') {
      return `<select class="form-input" data-mac-val="${i}">${statusSelectOptions(a.value, { excludeClosed: true })}</select>`;
    }
    if (a.kind === 'category') {
      const choices = CATEGORIES.filter(c => c.is_active);
      if (a.value && !choices.some(c => c.key === a.value)) choices.push({ key: a.value, label: (CATEGORIES.find(c => c.key === a.value)?.label || a.value) + ' (unavailable)', is_active: false });
      return `<select class="form-input" data-mac-val="${i}"><option value="" ${!a.value ? 'selected' : ''}>Uncategorised</option>${choices.map(c => `<option value="${esc(c.key)}" ${a.value === c.key ? 'selected' : ''} ${!c.is_active ? 'disabled' : ''}>${window.escHtml(c.label)}</option>`).join('')}</select>`;
    }
    if (a.kind === 'priority') {
      return `<select class="form-input" data-mac-val="${i}">${['urgent','high','normal','low'].map(v=>`<option value="${v}" ${a.value===v?'selected':''}>${v}</option>`).join('')}</select>`;
    }
    if (a.kind === 'assign') {
      return `<select class="form-input" data-mac-val="${i}"><option value="unassign" ${a.value==='unassign'?'selected':''}>Unassign</option>${AGENTS.map(ag=>`<option value="${window.escAttr(ag.name)}" ${a.value===ag.name?'selected':''}>${window.escHtml(ag.name)}</option>`).join('')}</select>`;
    }
    if (a.kind === 'reply') {
      return `<select class="form-input" data-mac-tpl="${i}">${CANNED_RESPONSES.map(r=>`<option value="${window.escAttr(r._uuid || r.id)}" ${a.templateId===(r._uuid || r.id)?'selected':''}>${window.escHtml(r.name)}</option>`).join('')}</select>`;
    }
    if (a.kind === 'tag') return `<select class="form-input" data-mac-val="${i}"><option value="">Choose a tag</option>${TAG_LIBRARY.map(t => `<option value="${esc(t.tag)}" ${a.value === t.tag ? 'selected' : ''}>${window.escHtml(t.tag)}</option>`).join('')}</select>`;
    if (a.kind === 'note') {
      return `<input class="form-input" data-mac-text="${i}" value="${esc(a.text)}" placeholder="Internal note text"/>`;
    }
    return `<input class="form-input" data-mac-val="${i}" value="${esc(a.value)}" placeholder="value"/>`;
  })();
  return `
    <div class="mac-step" data-mac-step="${i}" style="display:flex;gap:6px;align-items:flex-start;margin-bottom:6px">
      <select class="form-input" style="flex:0 0 130px" data-mac-kind="${i}" data-change-action="macros.stepKind" data-idx="${i}">${MAC_ACTION_KINDS.map(k=>`<option value="${k.kind}" ${a.kind===k.kind?'selected':''}>${k.label}</option>`).join('')}</select>
      <div style="flex:1">${valueInput}</div>
      <button type="button" class="btn btn-sm" data-action="macros.removeStep" data-idx="${i}" title="Remove step">×</button>
    </div>`;
}

function macFormBody(m) {
  const esc = s => window.escAttr(s || '');
  const steps = (m?.actions || []).map(macStepRow).join('');
  return `
    <div class="form-row"><label class="form-label">Name</label><input class="form-input" id="mac-name" value="${esc(m?.name)}" placeholder="e.g. Waiting on customer"/></div>
    <div class="form-grid">
      <div class="form-row"><label class="form-label">Icon (emoji)</label><input class="form-input" id="mac-icon" value="${esc(m?.icon || '⚡')}" maxlength="2"/></div>
      <div class="form-row"><label class="form-label">Description</label><input class="form-input" id="mac-desc" value="${esc(m?.description)}" placeholder="What this macro does"/></div>
    </div>
    <div class="form-row">
      <label class="form-label" style="display:flex;align-items:center;justify-content:space-between">Steps <button type="button" class="btn btn-sm" data-action="macros.addStep">+ Add step</button></label>
      <div id="mac-steps">${steps}</div>
    </div>`;
}

function _macReadDraft() {
  const root = document.getElementById('mac-steps');
  if (!root) return [];
  return [...root.querySelectorAll('[data-mac-step]')].map(row => {
    const i = row.dataset.macStep;
    const kind = row.querySelector(`[data-mac-kind="${i}"]`).value;
    const tplEl = row.querySelector(`[data-mac-tpl="${i}"]`);
    const txtEl = row.querySelector(`[data-mac-text="${i}"]`);
    const valEl = row.querySelector(`[data-mac-val="${i}"]`);
    if (kind === 'reply') return { kind, templateId: tplEl?.value };
    if (kind === 'category') return { kind, value: valEl?.value || null };
    if (kind === 'note')  return { kind, text: txtEl?.value };
    return { kind, value: valEl?.value };
  });
}

function _macReplaceSteps(actions) {
  const root = document.getElementById('mac-steps');
  if (!root) return;
  root.innerHTML = actions.map(macStepRow).join('');
}

function macAddStep() {
  const draft = _macReadDraft();
  draft.push({ kind:'status', value:'open' });
  _macReplaceSteps(draft);
}
function macRemoveStep(i) {
  const draft = _macReadDraft();
  draft.splice(i, 1);
  _macReplaceSteps(draft);
}
function macStepKindChange(i, newKind) {
  const draft = _macReadDraft();
  // Reset value when kind changes; pick a sensible default per kind so the row
  // doesn't render empty inputs.
  const defaults = { status:'open', priority:'normal', assign:'unassign', tag:'', category:'', reply: CANNED_RESPONSES[0]?._uuid || CANNED_RESPONSES[0]?.id, note:'' };
  draft[i] = { kind: newKind };
  if (newKind === 'reply') draft[i].templateId = defaults.reply;
  else if (newKind === 'note') draft[i].text = '';
  else draft[i].value = defaults[newKind] || '';
  _macReplaceSteps(draft);
}

function macNew() { macOpen(null); }
function macEdit(id) { const m = MACROS.find(x => x.id === id); if (m) macOpen(m); }

function macOpen(m) {
  if (!can('tools.templates')) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  let saving = false;
  showModal(m ? 'Edit macro' : 'New macro', macFormBody(m || { actions: [{ kind:'status', value:'pending' }] }) +
    '<p id="mac-error" role="status"></p>', async () => {
    if (saving || workspace !== getWorkspaceId() || jwt !== getJwt()) return;
    const name = input.value.trim();
    const actions = _macReadDraft();
    if (!name || !actions.length) { status.textContent = 'Enter a name and at least one step.'; return; }
    const body = { name, icon: document.getElementById('mac-icon').value.trim() || '⚡',
      description: document.getElementById('mac-desc').value.trim(), actions };
    saving = true; button.disabled = true;
    try {
      const saved = jwt ? mapMacro((m?._uuid
        ? await apiPut('/api/v1/macros/' + m._uuid, body)
        : await apiPost('/api/v1/macros', body)).macro)
        : { ...body, id: m?.id || macNextId(), usageCount: m?.usageCount || 0, lastUsed: m?.lastUsed || null };
      if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
      if (m) Object.assign(m, saved); else MACROS.unshift(saved);
      if (document.getElementById('mac-name') === input) { closeModal(); renderPage('macros'); }
    } catch (err) { if (status.isConnected) status.textContent = "Couldn't save: " + err.message; }
    finally { saving = false; if (button.isConnected) button.disabled = false; }
  }, m ? 'Save' : 'Create');
  const input = document.getElementById('mac-name');
  const status = document.getElementById('mac-error');
  const button = document.querySelector('#modal-container [data-action="modal.confirm"]');
}

function macDelete(id) {
  if (!can('tools.templates')) return;
  const m = MACROS.find(x => x.id === id); if (!m) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  let saving = false;
  showModal('Delete macro', '<p>Delete <strong>' + window.escHtml(m.name) + '</strong>?</p>', async () => {
    if (saving || workspace !== getWorkspaceId() || jwt !== getJwt()) return;
    saving = true;
    try {
      if (jwt) await apiDelete('/api/v1/macros/' + m._uuid);
      if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
      const i = MACROS.indexOf(m); if (i >= 0) MACROS.splice(i, 1);
      closeModal(); renderPage('macros');
    } catch (err) { alert("Couldn't delete macro: " + err.message); }
    finally { saving = false; }
  }, 'Delete');
}

export function renderMacros() {
  const admin = can('tools.templates');
  const ql = MACRO_FILTER_QUERY.trim().toLowerCase();
  let list = [...MACROS];
  if (ql) list = list.filter(m =>
    m.name.toLowerCase().includes(ql) ||
    (m.description||'').toLowerCase().includes(ql) ||
    (m.actions||[]).some(a => (a.value||a.text||a.templateId||'').toLowerCase().includes(ql))
  );
  const total = MACROS.length;
  const totalUses = MACROS.reduce((s, m) => s + (m.usageCount || 0), 0);
  const top = [...MACROS].sort((a,b) => (b.usageCount||0) - (a.usageCount||0))[0];

  const rows = list.map(m => `
    <tr>
      <td><span style="font-size:14px;margin-right:6px">${window.escHtml(m.icon || '⚡')}</span><strong>${window.escHtml(m.name)}</strong></td>
      <td style="color:var(--ink2)">${window.escHtml(m.description || '')}</td>
      <td>
        <div style="font-size:11px;color:var(--ink2);line-height:1.6">
          ${(m.actions || []).map(a => `<span style="display:inline-block;margin-right:6px">${macActionSummary(a)}</span>`).join('')}
        </div>
      </td>
      <td style="font-family:'DM Mono',monospace;font-size:12px">${m.usageCount || 0}</td>
      <td style="font-family:'DM Mono',monospace;font-size:11px;color:var(--ink3)">${window.escHtml(m.lastUsed || '—')}</td>
      ${admin ? `<td style="text-align:right;white-space:nowrap">
        <button class="btn btn-sm" data-action="macros.edit" data-id="${window.escAttr(m.id)}">Edit</button>
        <button class="btn btn-sm btn-danger" data-action="macros.delete" data-id="${window.escAttr(m.id)}">Delete</button>
      </td>` : ''}
    </tr>`).join('');

  return `
    <div class="page">
      <div class="topbar">
        <div class="tb-title">Macros</div>
        ${admin
          ? `<button class="btn btn-solid btn-sm" data-action="macros.new">+ New Macro</button>`
          : `<span style="font-size:11px;color:var(--ink3);font-style:italic">Read-only — admin access required to edit</span>`}
      </div>
      <div class="kpi-bar">
        <div class="kpi"><div class="kpi-n">${total}</div><div class="kpi-l">Macros</div></div>
        <div class="kpi"><div class="kpi-n c-blue">${totalUses}</div><div class="kpi-l">Total uses</div></div>
        <div class="kpi"><div class="kpi-n c-purple" style="font-size:18px;line-height:1.1">${top ? window.escHtml(top.name) : '—'}</div><div class="kpi-l">Most used ${top ? '· ' + (top.usageCount || 0) : ''}</div></div>
      </div>
      <div class="filter-bar">
        <span class="filter-label">Search</span>
        <input class="filter-select" placeholder="name, description, action…" style="width:300px" value="${window.escHtml(MACRO_FILTER_QUERY)}" data-input-action="macros.filter"/>
        <span style="font-family:'DM Mono',monospace;font-size:11px;color:var(--ink3);margin-left:auto">${list.length} of ${total}</span>
      </div>
      <div class="page-scroll">
        <table class="tbl">
          <thead><tr>
            <th>Macro</th><th>Description</th><th>Steps</th><th>Uses</th><th>Last used</th>
            ${admin?'<th style="text-align:right">Actions</th>':''}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${list.length===0 ? `<div class="empty-state"><div class="empty-line"></div><div class="empty-txt">No macros match</div><div class="empty-line"></div></div>` : ''}
        <div style="margin-top:14px;font-size:11px;color:var(--ink3);line-height:1.5;padding:0 4px">Macros run on a single ticket from the ticket sidebar (<strong style="color:var(--ink2)">⚡ Apply macro</strong>) or across a selection from the tickets list bulk action bar. Steps run in order through the standard mutation paths so audit logging, SLA refresh, and CSAT triggers stay correct.</div>
      </div>
    </div>`;
}

registerActions({
  'macros.insert': ds => {
    const target = templateInsertTarget;
    const index = CANNED_RESPONSES.findIndex(r => (r._uuid || r.id) === ds.templateId);
    if (target?.id === ds.id && target.onInsert) {
      if (target.workspace === getWorkspaceId() && target.jwt === getJwt() && index >= 0) return target.onInsert(CANNED_RESPONSES[index]);
      return;
    }
    return insertMacro(ds.id, index);
  },
  'macros.gotoManage': () => { closeModal(); navTo('macros'); },
  'macros.removeStep': (ds) => macRemoveStep(parseInt(ds.idx, 10)),
  'macros.addStep':    () => macAddStep(),
  'macros.edit':       (ds) => macEdit(ds.id),
  'macros.delete':     (ds) => macDelete(ds.id),
  'macros.new':        () => macNew(),
});

registerChangeActions({
  // step-kind select in the macro editor (idx on data-idx, new kind on el.value)
  'macros.stepKind': (ds, el) => macStepKindChange(parseInt(ds.idx, 10), el.value),
  // bulk "run macro" select rendered by tickets/list.js
  'macros.bulkRun':  (ds, el) => bulkRunMacro(el.value),
});

registerActions({
  // Buttons support pointer and keyboard activation.
  'macros.runAndClose': (ds) => {
    const target = macroApplyTarget;
    macroApplyTarget = null;
    closeModal();
    if (!target || target.ticketId !== ds.ticketId || target.workspace !== getWorkspaceId() || target.jwt !== getJwt()) return;
    if (target.onApply) {
      const macro = MACROS.find(m => m.id === ds.macroId);
      if (macro) return target.onApply(macro);
      return;
    }
    return runMacro(ds.macroId, ds.ticketId);
  },
});

registerInputActions({
  'macros.filter': (ds, el) => { setMacroFilterQuery(el.value); renderPage('macros'); },
});
