import { can } from '../core/permissions.js';
// ─── Response templates ──────────────────────────────────────────────────────
// Admin-managed library of canned reply texts. Agents pick one from the
// composer's "Response templates" panel; macros (tickets/macros.js)
// reference them by id for reply-step actions.
//
// Click/change/input handlers route through core/event-delegation.js.
// `renderTemplates` is the only export (the app.js router calls it).
//
// External reaches (interim, via window): isAdmin, escHtml, escAttr — all
// still in app.js. showModal and closeModal are direct ES imports.

import { CANNED_RESPONSES, TICKETS } from '../core/data.js';
import { CURRENT_TICKET, COMPOSE_TAB, TPL_FILTER_CAT, TPL_QUERY, setTplFilterCat, setTplQuery } from '../core/state.js';
import { callClaude } from '../ai/client.js';
import { showToast } from '../core/toast.js';
import { renderPage } from '../core/router.js';
import { registerActions, registerChangeActions, registerInputActions } from '../core/event-delegation.js';
import { apiPost, apiPatch, apiDelete, getJwt, getWorkspaceId } from '../core/api-client.js';
import { showModal, closeModal } from '../core/modal.js';
import { mountComposer, disposeComposer, getHtml, getPlainText, setText, insertAtCursor } from './composer.js';
import { filterTemplates, templateCategories, templateCategory } from './template-search.js';
import { favouriteButton, favouriteStatus } from './template-favourites.js';
import { buildText, changeList, sameText } from './template-changes.js';
import { TRANSLATOR_LANGS } from '../ai/languages.js';

export function renderTemplates() {
  const admin = can('tools.templates');
  const list = filterTemplates(CANNED_RESPONSES, TPL_QUERY, TPL_FILTER_CAT);
  const total = CANNED_RESPONSES.length;
  const cats = templateCategories(CANNED_RESPONSES);

  const rows = list.map(t => {
    const preview = (t.text || '').replace(/\n+/g, ' ').slice(0, 120);
    return `<tr>
      <td class="bold">${window.escHtml(t.id)}</td>
      <td style="font-weight:500;color:var(--ink)">${window.escHtml(t.name)}</td>
      <td><span class="tag tag-neutral" style="font-size:10px">${window.escHtml(templateCategory(t))}</span>${t.language ? ` <span class="tag tag-neutral" style="font-size:10px">${window.escHtml(t.language)}</span>` : ''}</td>
      <td style="font-size:12px;color:var(--ink2);max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${window.escHtml(preview)}</td>
      <td>${favouriteButton(t)}</td>
      ${admin ? `<td style="text-align:right;white-space:nowrap">
        <button class="btn btn-sm" data-action="templates.edit" data-tpl-id="${window.escAttr(t.id)}">Edit</button>
        <button class="btn btn-sm" data-action="templates.duplicate" data-tpl-id="${window.escAttr(t.id)}">Duplicate</button>
        <button class="btn btn-sm btn-danger" data-action="templates.delete" data-tpl-id="${window.escAttr(t.id)}">Delete</button>
      </td>` : ''}
    </tr>`;
  }).join('');

  return `
    <div class="page template-library-page">
      <div class="topbar">
        <div class="tb-title">Response Templates</div>
        ${admin
          ? `<button class="btn btn-solid btn-sm" data-action="templates.new">+ New Template</button>`
          : `<span style="font-size:11px;color:var(--ink3)">You can pin favourites. Only admins can edit templates.</span>`}
      </div>
      <div class="kpi-bar">
        <div class="kpi"><div class="kpi-n">${total}</div><div class="kpi-l">Templates</div></div>
        <div class="kpi"><div class="kpi-n c-blue">${cats.length}</div><div class="kpi-l">Categories</div></div>
        <div class="kpi"><div class="kpi-n c-purple">${CANNED_RESPONSES.filter(t => /\{name\}|\{ticket\}|\{brand\}|\{agent\}/.test(t.text||'')).length}</div><div class="kpi-l">With variables</div></div>
        <div class="kpi"><div class="kpi-n c-amber">${Math.round(CANNED_RESPONSES.reduce((s,t)=>s+(t.text||'').length,0)/(total||1))}</div><div class="kpi-l">Avg chars</div></div>
      </div>
      <div class="filter-bar">
        <label class="template-library-search" for="tpl-search">Search templates
        <input type="search" class="filter-select" placeholder="Name, category, or reply text" value="${window.escAttr(TPL_QUERY)}" data-input-action="templates.setQuery" id="tpl-search"/></label>
        <label for="tpl-category">Category
        <select class="filter-select" id="tpl-category" aria-label="Category" data-change-action="templates.setFilterCat">
          <option value="" ${TPL_FILTER_CAT===''?'selected':''}>All categories</option>
          ${cats.map(c => `<option value="${window.escAttr(c)}" ${TPL_FILTER_CAT===c?'selected':''}>${window.escHtml(c)}</option>`).join('')}
        </select></label>
        <span style="font-family:'DM Mono',monospace;font-size:11px;color:var(--ink3);margin-left:auto">${list.length} of ${total}</span>
      </div>
      <div class="page-scroll">
        <div class="template-favourites-status">${favouriteStatus()}</div>
        <table class="tbl">
          <thead><tr>
            <th>ID</th><th>Name</th><th>Category</th><th>Preview</th><th>Favourite</th>
            ${admin?'<th style="text-align:right">Actions</th>':''}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${list.length===0 ? `<div class="empty-state"><div class="empty-line"></div><div class="empty-txt">No templates match</div><div class="empty-line"></div></div>` : ''}
        <div style="margin-top:14px;font-size:11px;color:var(--ink3);line-height:1.5">Variables auto-fill at insert time: <code style="font-family:'DM Mono',monospace;font-size:11px">{name}</code> = customer first name, <code style="font-family:'DM Mono',monospace;font-size:11px">{ticket}</code> = ticket id, <code style="font-family:'DM Mono',monospace;font-size:11px">{brand}</code> = customer brand, <code style="font-family:'DM Mono',monospace;font-size:11px">{agent}</code> = assigned agent.</div>
      </div>
    </div>`;
}

globalThis.window?.addEventListener?.('respovia:template-favourites', () => {
  if (!document.querySelector('.template-library-page')) return;
  const focused = document.activeElement, key = focused?.dataset.templateKey;
  const id = focused?.id, position = focused?.selectionStart;
  renderPage('templates');
  const next = key ? [...document.querySelectorAll('.template-pin')].find(button => button.dataset.templateKey === key) : id ? document.getElementById(id) : null;
  if (next && !next.disabled) {
    next.focus();
    if (position != null && next.type === 'search') next.setSelectionRange(position, position);
  }
});

function tplSetQuery(q) {
  const previous = document.getElementById('tpl-search');
  const position = previous?.selectionStart ?? q.length;
  setTplQuery(q);
  renderPage('templates');
  const input = document.getElementById('tpl-search');
  if (input) { input.focus(); input.setSelectionRange(position, position); }
}

function tplFormBody(t) {
  const cats = [...new Set(CANNED_RESPONSES.map(x => x.category || 'General'))];
  const esc = s => window.escAttr(s || '');
  return `
    <div class="form-grid">
      <div class="form-row"><label class="form-label" for="tpl-name">Name</label><input class="form-input" id="tpl-name" value="${esc(t?.name)}" placeholder="e.g. Outage acknowledgement"/></div>
      <div class="form-row"><label class="form-label" for="tpl-cat">Category</label>
        <input class="form-input" id="tpl-cat" list="tpl-cat-list" value="${esc(t?.category)}" placeholder="General"/>
        <datalist id="tpl-cat-list">${cats.map(c => `<option value="${window.escHtml(c)}">`).join('')}</datalist>
      </div>
    </div>
    <div class="form-row"><label class="form-label" for="tpl-language">Language</label>
      <select class="form-input" id="tpl-language"><option value="">Any language</option>${TRANSLATOR_LANGS.map(l => `<option value="${window.escAttr(l)}" ${l === t?.language ? 'selected' : ''}>${window.escHtml(l)}</option>`).join('')}</select>
      <div style="font-size:11px;color:var(--ink3);margin-top:4px">Templates in the customer's language are listed first when an agent inserts a template.</div>
    </div>
    ${t?.segments ? `<div class="form-row tpl-changes" id="tpl-changes">${tplChangesHtml()}</div>` : ''}
    <div class="form-row">
      <label class="form-label">Body</label>
      <div id="compose-template-editor" data-rich="1" style="min-height:160px"></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px" aria-label="Insert a variable">
        ${['name', 'ticket', 'brand', 'agent'].map(key => `<button type="button" class="btn btn-sm" data-action="templates.variable" data-variable="${key}">{${key}}</button>`).join('')}
      </div>
      <div id="tpl-editor-status" role="status" style="font-size:12px;margin-top:8px">Loading editor…</div>
    </div>`;
}

// ─── Saving a reply as a template ────────────────────────────────────────────
// The API swaps personal details for placeholders by rule (no AI). The agent
// sees each swap and can turn it back. `seedState` belongs to the open editor.
const EDITOR = 'template-editor';
const MAX_TEMPLATE_TEXT = 20000;
let seedState = null;

function tplChangesHtml() {
  const state = seedState;
  if (!state) return '';
  const esc = window.escHtml;
  const groups = changeList(state.segments);
  // Each swap is its own row, with the words around it, so one "Can" can be
  // kept ("Can you confirm") while another stays a placeholder ("Hi {name}").
  const rows = groups.map(change => {
    const kept = state.kept.has(change.index);
    return `<li class="tpl-change${kept ? ' is-kept' : ''}">
      <span class="tpl-change-text"><span class="tpl-change-context">${change.before ? '…' + esc(change.before) : ''}</span><span class="tpl-change-original">${esc(change.original)}</span><span class="tpl-change-context">${change.after ? esc(change.after) + '…' : ''}</span>
        <span class="tpl-change-arrow">${kept ? 'kept, not replaced with' : 'replaced with'}</span>
        <code>${esc(change.placeholder)}</code></span>
      <button type="button" class="btn btn-sm" data-action="templates.keepChange" data-index="${change.index}" aria-pressed="${kept}" aria-label="${kept ? 'Replace again' : 'Keep original'}: ${window.escAttr(change.original)}" ${state.busy ? 'disabled' : ''}>${kept ? 'Replace again' : 'Keep original'}</button>
    </li>`;
  }).join('');
  return `<div class="form-label" id="tpl-changes-label">Details replaced</div>
    ${groups.length ? `<ul class="tpl-change-list" aria-labelledby="tpl-changes-label">${rows}</ul>`
      : state.rewritten ? '' : '<p class="tpl-change-note">No personal details were found. Read the text before saving.</p>'}
    ${state.note ? `<p class="tpl-change-note" role="status">${esc(state.note)}</p>` : ''}
    <p class="tpl-change-note">${can('tools.ai') ? `<button type="button" class="btn btn-sm" data-action="templates.tidyAi" ${state.busy ? 'disabled' : ''}>Tidy with AI</button> Optional. Rewrites the text with AI and uses AI credit. ` : ''}${can('admin.inboxes') ? 'Change what is replaced in Configuration, Template Rules.' : ''}</p>`;
}

function tplPaintChanges(focusIndex) {
  const host = document.getElementById('tpl-changes');
  if (!host) return;
  host.innerHTML = tplChangesHtml();
  if (focusIndex !== undefined) host.querySelector(`[data-action="templates.keepChange"][data-index="${focusIndex}"]`)?.focus();
}

function tplKeepChange(index) {
  const state = seedState;
  if (!state || state.busy || !document.getElementById('tpl-changes')) return;
  if (typeof state.segments[index]?.original !== 'string') return;
  // Rebuilding the text would throw away what the agent has typed since.
  // That includes formatting (bold, a link), which is saved with the template.
  if (!sameText(getPlainText(EDITOR), state.built) || getHtml(EDITOR) !== state.builtHtml) {
    state.note = 'You have edited the text, so this list can no longer change it. Make the change in the text below.';
    tplPaintChanges(index);
    return;
  }
  if (state.kept.has(index)) state.kept.delete(index); else state.kept.add(index);
  state.built = buildText(state.segments, state.kept);
  state.note = '';
  setText(EDITOR, state.built);
  state.builtHtml = getHtml(EDITOR);
  tplPaintChanges(index);
}

async function tplTidyAi() {
  const state = seedState;
  if (!state || state.busy || !can('tools.ai') || !document.getElementById('tpl-changes')) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  state.busy = true;
  state.note = 'Tidying with AI…';
  tplPaintChanges();
  try {
    // AI tidies what is in the editor now: the agent's choices and edits so far.
    const sentText = getPlainText(EDITOR), sentHtml = getHtml(EDITOR);
    if (!sentText.trim()) throw new Error('there is no text to tidy');
    const result = await callClaude({ action: 'generic_template', ticketId: state.ticketUuid,
      messages: [{ role: 'user', content: sentText }], maxTokens: 2048, replyFormat: true });
    if (seedState !== state || workspace !== getWorkspaceId() || jwt !== getJwt()) return;
    // Anything typed while AI was working is kept, and the AI text dropped.
    if (getPlainText(EDITOR) !== sentText || getHtml(EDITOR) !== sentHtml) {
      state.note = 'You edited the template while AI was working, so your text was kept. Choose Tidy with AI again to tidy it as it is now.';
      return;
    }
    if (!result.text.trim()) throw new Error('No template was generated');
    setText(EDITOR, result.text);
    Object.assign(state, { segments: [], built: result.text, builtHtml: getHtml(EDITOR), rewritten: true,
      note: ['Rewritten with AI. Read it before saving.', ...(result.data?.internal?.notes || [])].join(' ') });
    state.kept.clear();
  } catch (error) {
    if (seedState === state) state.note = `AI could not tidy this template: ${error?.message || 'please try again'}. The text below is unchanged.`;
  } finally {
    if (seedState === state) { state.busy = false; tplPaintChanges(); }
  }
}

function tplNextId() {
  const max = Math.max(0, ...CANNED_RESPONSES.map(x => parseInt((x.id||'').split('-')[1] || '0', 10)));
  return 'TPL-' + String(max + 1).padStart(3, '0');
}

function tplApiBacked() {
  return !!getJwt();
}

function tplMapResponse(r) {
  return {
    _uuid:    r.id,
    id:       r.display_id,
    name:     r.name,
    category: r.category || '',
    text:     r.body || '',
    html:     r.body_html || null,
    language: r.language || null,
  };
}

function tplNew() {
  tplOpen(null);
}

function tplEdit(id) {
  const t = CANNED_RESPONSES.find(x => x.id === id); if (!t) return;
  tplOpen(t);
}

function tplOpen(t, seed = null) {
  if (!can('tools.templates')) return;
  const editorId = 'template-editor';
  const workspace = getWorkspaceId();
  const jwt = getJwt();
  let ready = false;
  let saving = false;
  disposeComposer(editorId);
  const initial = t || seed;
  seedState = seed?.segments ? { segments: seed.segments, kept: new Set(), built: seed.text, builtHtml: null,
    ticketUuid: seed.ticketUuid, note: '', busy: false, rewritten: false } : null;
  const openedSeed = seedState;
  showModal(t ? `Edit ${t.id}` : 'New template', tplFormBody(initial), async () => {
    if (!ready || saving || workspace !== getWorkspaceId() || jwt !== getJwt()) return;
    const name = document.getElementById('tpl-name').value.trim();
    const cat  = document.getElementById('tpl-cat').value.trim() || 'General';
    const text = getPlainText(editorId);
    const html = getHtml(editorId);
    const language = document.getElementById('tpl-language').value || null;
    if (!name || (!text.trim() && !html)) {
      status.textContent = 'Enter a name and a template body.';
      return;
    }
    saving = true;
    button.disabled = true;
    try {
      let saved;
      if (tplApiBacked()) {
        const body = { name, category: cat, body: text, body_html: html, language };
        const response = t?._uuid
          ? await apiPatch(`/api/v1/canned-responses/${t._uuid}`, body)
          : await apiPost('/api/v1/canned-responses', body);
        saved = tplMapResponse(response.canned_response);
      } else saved = { id: t?.id || tplNextId(), name, category: cat, text, html, language };
      if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
      if (t) Object.assign(t, saved); else CANNED_RESPONSES.unshift(saved);
      if (document.getElementById('tpl-name') === nameInput) {
        disposeComposer(editorId);
        closeModal();
        if (!seed) renderPage('templates');
        else showToast('Template saved. You can insert it from Macros.', 'success');
      }
    } catch (err) {
      if (status.isConnected) status.textContent = `Couldn't save: ${err?.message || err}`;
    } finally {
      saving = false;
      if (button.isConnected) button.disabled = false;
    }
  }, t ? 'Save' : 'Create', true);
  const nameInput = document.getElementById('tpl-name');
  const host = document.getElementById('compose-' + editorId);
  const status = document.getElementById('tpl-editor-status');
  const button = document.querySelector('#modal-container [data-action="modal.confirm"]');
  button.disabled = true;
  mountComposer(editorId, { initialHtml: initial?.html, placeholder: 'Write a response…' }).catch(() => null).then(q => {
    if (document.getElementById('tpl-name') !== nameInput) return;
    if (q) {
      q.root.setAttribute('role', 'textbox');
      q.root.setAttribute('aria-label', 'Template body');
      q.root.setAttribute('aria-multiline', 'true');
      if (!initial?.html) setText(editorId, initial?.text || '');
      status.textContent = 'Review for personal details and one-off promises before saving. Use {name} for the customer and {transaction_reference} or other named placeholders for details to fill in later.' + (seed?.notes?.length ? ' ' + seed.notes.join(' ') : '');
    } else {
      const fallback = document.createElement('textarea');
      fallback.id = host.id;
      fallback.className = 'form-input';
      fallback.style.minHeight = '160px';
      fallback.value = initial?.text || '';
      fallback.setAttribute('aria-label', 'Template body');
      host.replaceWith(fallback);
      status.textContent = 'Rich editor unavailable. Saving will use plain text.';
    }
    // What the editor holds before the agent touches it, formatting included.
    if (openedSeed && seedState === openedSeed) openedSeed.builtHtml = getHtml(editorId);
    ready = true;
    button.disabled = false;
  });
}

let generatingTemplate = false;
export async function saveReplyAsTemplate(ticketId, messageIndex) {
  if (!can('tools.templates') || generatingTemplate) return;
  const ticket = TICKETS.find(t => t.id === ticketId);
  const message = messageIndex === undefined ? null : ticket?.msgs?.[messageIndex];
  if (!ticket?._uuid || (messageIndex !== undefined && message?.r !== 'agent')) return;
  if (!message && COMPOSE_TAB !== 'reply') return;
  const text = message ? message.t : getPlainText(ticketId);
  if (!text?.trim()) { showToast('Write a reply first.', 'error'); return; }
  // Never cut a long reply short without saying so.
  if (text.length > MAX_TEMPLATE_TEXT) { showToast(`This reply is longer than the ${MAX_TEMPLATE_TEXT.toLocaleString('en')} characters a template can hold. Shorten it, then save it as a template.`, 'error'); return; }
  const workspace = getWorkspaceId(), jwt = getJwt();
  generatingTemplate = true;
  const buttons = [...document.querySelectorAll('[data-action="td.saveTemplate"]')];
  buttons.forEach(button => { button.disabled = true; button.textContent = 'Preparing template…'; });
  try {
    // Built-in rules, no AI: the API swaps personal details for placeholders.
    const result = await apiPost('/api/v1/template-rules/preview', { text, ticketId: ticket._uuid });
    if (workspace !== getWorkspaceId() || jwt !== getJwt() || CURRENT_TICKET !== ticketId) return;
    tplOpen(null, { name: '', category: 'General', text: result.text, segments: result.segments || [], ticketUuid: ticket._uuid });
  } catch (error) {
    if (workspace === getWorkspaceId() && jwt === getJwt()) showToast(error.message || 'Could not prepare a template.', 'error');
  } finally {
    generatingTemplate = false;
    buttons.forEach(button => { if (button.isConnected) { button.disabled = false; button.textContent = 'Save as template'; } });
  }
}

function tplDuplicate(id) {
  if (!can('tools.templates')) return;
  const orig = CANNED_RESPONSES.find(x => x.id === id); if (!orig) return;
  (async () => {
    if (orig._uuid) {
      let resp;
      try { resp = await apiPost('/api/v1/canned-responses', { name: orig.name + ' (copy)', category: orig.category, body: orig.text, body_html: orig.html || null, language: orig.language || null }); }
      catch (err) { alert(`Couldn't duplicate: ${err?.message || err}`); return; }
      CANNED_RESPONSES.unshift(tplMapResponse(resp.canned_response));
    } else {
      CANNED_RESPONSES.unshift({ id:tplNextId(), name:orig.name + ' (copy)', category:orig.category, text:orig.text, html:orig.html || null, language:orig.language || null });
    }
    renderPage('templates');
  })();
}

function tplDelete(id) {
  if (!can('tools.templates')) return;
  const t = CANNED_RESPONSES.find(x => x.id === id); if (!t) return;
  showModal('Delete template', `<div style="font-size:13px;color:var(--ink2);line-height:1.6">Permanently delete <strong style="color:var(--ink)">${window.escHtml(t.name)}</strong>?</div>`, async () => {
    if (t._uuid) {
      try { await apiDelete(`/api/v1/canned-responses/${t._uuid}`); }
      catch (err) { alert(`Couldn't delete: ${err?.message || err}`); return; }
    }
    const i = CANNED_RESPONSES.findIndex(x => x.id === id);
    if (i >= 0) CANNED_RESPONSES.splice(i, 1);
    closeModal(); renderPage('templates');
  }, 'Delete');
}

registerActions({
  'templates.variable': (ds) => {
    if (['name', 'ticket', 'brand', 'agent'].includes(ds.variable)) insertAtCursor('template-editor', `{${ds.variable}}`);
  },
  'templates.keepChange': (ds) => tplKeepChange(Number(ds.index)),
  'templates.tidyAi':    () => tplTidyAi(),
  'templates.new':       () => tplNew(),
  'templates.edit':      (ds) => tplEdit(ds.tplId),
  'templates.duplicate': (ds) => tplDuplicate(ds.tplId),
  'templates.delete':    (ds) => tplDelete(ds.tplId),
});

registerChangeActions({
  'templates.setFilterCat': (ds, el) => { setTplFilterCat(el.value); renderPage('templates'); document.getElementById('tpl-category')?.focus(); },
});

registerInputActions({
  'templates.setQuery': (ds, el) => tplSetQuery(el.value),
});
