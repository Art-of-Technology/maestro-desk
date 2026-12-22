import { mountLanguageAvailability } from '../ai/language-availability.js';
export { applySentStatus };
import { can, applyPermissionControls } from '../core/permissions.js';
import { statusChoice, statusLabel, selectedStatus, statusSelectOptions, loadStatusOptions, statusOptionsState } from './status-options.js';
import { sendActions, SEND_WITHOUT_AI_HINT } from './send-actions.js';
import { invalidateAgentReport } from '../agents/statistics.js';
import { showNoteEditor, showNoteHistory, recordDemoNoteRevision } from '../core/note-editor.js';
import { applySavedActivity } from '../core/ticket-history.js';
import { showSavedTicketActivity } from '../core/activity-feed.js';
import { copyButton } from '../core/copy.js';
import { ticketCreatedLabel, ticketDateMs } from './date-sort.js';
import { appendTemplate } from './template-content.js';
import { replyWarnings } from './reply-preflight.js';
import { saveReplyAsTemplate } from './templates.js';
// ─── Ticket Detail ────────────────────────────────────────────────────────────
// The per-ticket detail view: header banners (snooze / merged), full sidebar
// (timing, SLA gauge, custom fields, mentions, attachments, linked tickets,
// macros, AI summary, KB suggestions), the activity log, and the compose
// pane with its AI / send / translate / mention controls. The create flow
// lives in tickets/new-ticket.js (which imports openTicket and
// notifyReplyDelivery from here).
//
// External reaches (interim, via window): escAttr, escHtml, fmtMinutes —
// all still in app.js. navTo is a direct ES import.

import { AGENTS, CANNED_RESPONSES, CUSTOMERS, KB_ARTICLES, TAG_LIBRARY, TICKETS } from '../core/data.js';
import { COMPOSE_TAB, CURRENT_TICKET, SESSION, TICKET_SELECTED_IDS, setAiThinking, setComposeTabValue, setCurrentTicket, setCurrentPage, setKbSelected } from '../core/state.js';
import { renderPage, updateNavBadges, highlightNav } from '../core/router.js';
import { syncRoute, ticketUrl } from '../core/url-navigation.js';
import { summarizeTicket, clearTicketSummary } from '../ai/summarize.js';
import { renderTagControls, mountTagControls, scheduleTagSuggestions } from './tag-controls.js';
import { changeTicketCategory, renderTicketCategory, ticketCategoryKey } from './category.js';
import { renderTicketInbox, showMoveInbox } from './inbox.js';
import { handoverStale, handoverText } from '../ai/handover.js';
import {
  AGENT_PREFERRED_LANG, TRANSLATOR_LANGS,
  translateText,
  toggleThreadTranslate, toggleAutoTranslateReplies,
  setCustomerLanguage, retryCustomerLanguage, hasMessageTranslation, hasSubjectTranslation, ensureConversationTranslation, messageTranslationError, conversationTranslationError,
  initialiseReplyLanguage, initialiseConversationView, ensureCustomerLanguage, customerLanguageStatus, outgoingLanguageStatus, prepareAndConfirmCustomerReply, latestCustomerText,
} from '../ai/translate.js';
import { aiAction } from '../ai/reply.js';
import { showPreviousReplies } from '../ai/previous-replies.js';
import {
  ticketTotalMinutes, ticketBillableMinutes,
  removeTimeEntry, showLogTimeModal,
} from './time-tracking.js';
import {
  formatSnoozeUntil, unsnoozeTicket, showSnoozeModal,
} from './snooze.js';
import {
  BUSINESS_HOURS, isWithinBusinessHours,
  computeTicketSLA, refreshTicketSLA, fmtSLAMinutes, findMatchingSLAPolicy,
} from './sla.js';
import {
  unlinkTicket, unmergeTicket,
  showLinkTicketModal, showMergeTicketModal,
} from './linked.js';
import {
  parseMentions, renderTextWithMentions,
  updateMentionDropdown, hideMentionDropdown,
  mentionDropdownKey,
} from './mentions.js';
import { messageTime, renderEmailDetails, renderEmailNameMismatch, renderEmailRetry, renderReplyRecipients, replyDraft, replyLabel, conversationNotStarted, changeReplyMode, replyRecipientPayload } from './email-details.js';
import './email-retry.js';
import './email-forward.js';
import { saveDraftRecipients } from './drafts.js';
import { loadDraft, saveDraft, clearDraft, clearAllDrafts, loadMessageReview, confirmedReplySuggestion,
  hydrateSharedAiDraft, activateSharedAiDraft, queueSharedAiDraftSave,
  refreshPersonalDraft, flushPersonalDraft, draftSyncStatus, draftHasConflict, personalDraftReady, personalDraftEditable,
  conflictingDraft, resolvePersonalDraft, prepareDraftSend, finishDraftSend, draftSnapshot, retryPersonalDrafts } from './drafts.js';
import { renderReplyReview } from '../ai/reply-review.js';
import { logTicketEvent, getTicketEvents } from '../core/activity-log.js';
import { showMacroPanel, showApplyMacroModal } from './macros.js';
import { showAttachPanel } from './attachments.js';
import { renderAttachmentChips } from './attachment-chips.js';
import { mountAttachmentThumbnails } from './attachment-thumbnails.js';
import {
  clear as clearComposer, clearCachedComposers, getHtml, getPlainText, insertAtCursor,
  isEmpty as isComposerEmpty, mountComposer,
} from './composer.js';
import { pendingAttachmentIds, renderPendingAttachments, attachmentsUploading } from './attachments.js';
import { captureTicketLayout, setComposerMode, syncTicketLayout } from './layout.js';
import { enableRemoteImages, renderMessageBody, renderEmptyEmailNotice, captureMessageScroll, restoreMessageScroll, sizeMessageFrames } from './message-html.js';
import { loadTicketDetail } from '../core/bootstrap.js';
import { apiPatch, apiPost, apiDelete, getJwt, getWorkspaceId } from '../core/api-client.js';
import { showToast } from '../core/toast.js';
import {
  KB_INTEGRATION, KB_TICKET_CACHE,
  refreshTicketKbSuggestions,
} from '../kb-integration/index.js';
import { showModal, closeModal, showDangerConfirm } from '../core/modal.js';
import { showSendConnectionError } from './send-connection.js';
import { ticketCSATBlock, notifySurveyResult } from './csat.js';
import { showCloseTickets, markTicketsSpam, closureDetails, unmarkSpamContact } from './closure.js';
import { closeReminder, clearCloseReminder, loadCloseReminder, dismissCloseReminder } from './close-reminder.js';
import { favouritesRow, templateFavourites, templateKey, loadTemplateFavourites } from './template-favourites.js';
import { chooseStatusReason } from './status-reasons.js';
import { runAssignmentRulesOnTicket, isAgentOOO } from './assignment-rules.js';
import { showGDPRModal, openCustomerModal } from '../customers/modals.js';
import { showContactDetailsModal } from '../customers/details-card.js';
import { refreshCustomerAccount } from '../customers/account-refresh.js';
import { navTo } from '../core/keybindings.js';
import {
  startPresence, setComposing, confirmIfOthersComposing,
  setTicketChangedCallback,
} from '../core/presence.js';
import { registerActions, registerChangeActions, registerInputActions } from '../core/event-delegation.js';
import './email-download.js';

// Live-sync hook: presence reports the server's tickets.updated_at on
// every heartbeat. When it moves (because another agent replied, tagged,
// re-assigned, etc.), force-reload the ticket detail and re-render iff
// the user is still on it. CURRENT_TICKET comes from core/state.js; the
// TICKETS lookup translates the heartbeat's uuid to our display_id.
//
// Locally-driven mutations also bump the server's updated_at, so the
// next heartbeat fires this callback too — refetch is redundant but
// harmless (~50ms) and self-corrects any local/canonical drift.
// Reload a ticket (and re-render it if it's the one open) given its server
// uuid. Driven by both the presence heartbeat's ticket_updated_at delta and
// the Pubby `ticket.changed` push (js/core/realtime.js) — same self-correcting
// refetch either way.
export function reloadTicketByUuid(changedUuid) {
  const t = TICKETS.find((x) => x._uuid === changedUuid);
  if (!t) return;
  loadTicketDetail(t.id, { force: true }).then(() => {
    if (CURRENT_TICKET === t.id) openTicket(t.id);
  }).catch((err) => console.warn('[ticket-detail] live-sync reload failed:'));
}
setTicketChangedCallback(({ uuid: changedUuid }) => reloadTicketByUuid(changedUuid));

// Sentiment badge for customer messages — colored dot + label next to
// the author name. Skipped silently when sentiment is null (not yet
// classified, or AI off for the workspace) and for neutral, which is
// the common case and doesn't need a visual cue.
function renderSentimentBadge(sentiment) {
  if (!sentiment || sentiment === 'neutral') return '';
  const palette = {
    angry:      { color: 'var(--red)',   label: 'ANGRY' },
    frustrated: { color: 'var(--amber)', label: 'FRUSTRATED' },
    positive:   { color: 'var(--green)', label: 'POSITIVE' },
  };
  const p = palette[sentiment];
  if (!p) return '';
  return ` <span title="AI sentiment: ${sentiment}" style="margin-left:8px;display:inline-flex;align-items:center;gap:4px;padding:1px 6px;font-size:9px;font-weight:600;color:${p.color};background:transparent;border:1px solid ${p.color};border-radius:3px;font-family:'DM Mono',monospace;letter-spacing:.04em">${p.label}</span>`;
}

function renderTicketCustomer(cust) {
  return `
            <div class="ts-heading" style="display:flex;align-items:center;justify-content:space-between">Customer${cust.mergedInto || cust.erased ? '' : `<button type="button" class="btn btn-sm" data-action="td.editContact" data-cust-id="${window.escAttr(cust.id)}">Edit contact</button>`}</div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
              <div style="width:32px;height:32px;border-radius:50%;background:var(--ink);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;color:var(--w);flex-shrink:0">${window.escHtml((cust.first || '').charAt(0))}${window.escHtml((cust.last || '').charAt(0))}</div>
              <div><div style="font-size:12px;font-weight:500;color:var(--ink)">${window.escHtml(cust.first)} ${window.escHtml(cust.last)}</div><div style="font-family:'Inter',sans-serif;font-size:11px;color:var(--ink3)">${window.escHtml(cust.id)}</div></div>
            </div>
            <div class="ts-contact" data-action="">
              <span class="ts-key">Email</span>
              <div class="ts-contact-value"><span>${window.escHtml(cust.email || 'No email address')}</span>${copyButton(cust.email, 'email address')}</div>
            </div>
            <div class="ts-row"><span class="ts-key">Brand</span><span class="ts-val">${window.escHtml(cust.brand)}</span></div>
            ${/^https?:\/\//i.test(cust.bo || '') ? `<div class="ts-row"><span class="ts-key">Backoffice</span><span class="ts-val"><a href="${window.escAttr(cust.bo)}" target="_blank" rel="noopener noreferrer">Open in backoffice ↗</a></span></div>` : ''}
            <div class="ts-row"><span class="ts-key">VIP</span><span class="vip-badge vip-${window.escAttr((cust.vip || '').toLowerCase())}">${window.escHtml(cust.vip)}</span></div>
            <div class="ts-row"><span class="ts-key">Jurisdiction</span><span class="ts-val">${window.escHtml(cust.jurisdiction)}</span></div>`;
}

// Update contact details and name comparisons without disturbing the composer or thread.
export function refreshTicketCustomer(cust) {
  const panel = document.getElementById('ticket-customer');
  if (panel?.dataset.custId !== cust.id) return;
  panel.innerHTML = renderTicketCustomer(cust);
  const ticket = TICKETS.find(t => t.id === CURRENT_TICKET && t.customerId === cust.id);
  if (!ticket) return;
  document.querySelectorAll('[data-email-name-index]').forEach(node => {
    node.innerHTML = renderEmailNameMismatch(ticket.msgs[Number(node.dataset.emailNameIndex)], cust);
  });
}

let composerAutoOpened = false;
export function openTicket(id) {
  const entering = CURRENT_TICKET !== id;
  const focusedLanguageAction = document.activeElement?.closest?.('.ticket-language-toggle')
    ? document.activeElement.dataset.action : null;
  const layout = captureTicketLayout(id);
  if (CURRENT_TICKET !== id) setComposeTabValue('reply');
  setCurrentTicket(id);
  const t = TICKETS.find(x => x.id === id);
  // Bad ticket IDs can reach here from stale notifications, deep-links
  // pasted from chat, or external modules calling window.openTicket after
  // a delete/merge. Fall back to the list so the page doesn't blank out.
  if (!t) { setCurrentTicket(null); return renderPage('tickets'); }
  // A ticket with no conversation yet opens with the editor showing, once per
  // visit (the thread may load after the first render); Minimise then sticks.
  // Not on phones, where the open editor covers the ticket (pages.css 600px).
  if (entering) composerAutoOpened = false;
  // Carry a focus the editor has not taken yet across the re-renders that follow.
  const previousPage = document.getElementById?.('ticket-page-' + id);
  let focusComposer = previousPage?.dataset?.focusComposer === 'true' && layout.mode !== 'read';
  // Never pull the cursor out of a dialog or field elsewhere in the app.
  const active = document.activeElement;
  const focusFree = !active || active === document.body || !!previousPage?.contains?.(active);
  if (!composerAutoOpened && conversationNotStarted(t) && can('tickets.reply')) {
    composerAutoOpened = true;
    const phone = !!globalThis.matchMedia?.('(max-width:600px)').matches;
    if (layout.mode === 'read' && COMPOSE_TAB === 'reply' && !phone) { layout.mode = 'edit'; focusComposer = true; }
  }
  if (!focusFree) focusComposer = false;
  void loadCloseReminder(t, { force: entering });
  if (entering) void loadTemplateFavourites();
  initialiseReplyLanguage(t);
  initialiseConversationView(t);
  setCurrentPage('tickets');
  document.body.dataset.currentPage = 'tickets';
  highlightNav('tickets');
  // Fire-and-forget API load of messages/tags/ai_tags/time_entries. The
  // ticket renders immediately with whatever's already in `t`; when the
  // fetch completes, the entry is mutated in place and we re-render iff
  // the user is still on this ticket. Skipped for demo personas
  // (loadTicketDetail no-ops when `t._uuid` is absent) and idempotent.
  if (t._uuid && !t._detailLoaded) {
    loadTicketDetail(id).then(() => {
      if (CURRENT_TICKET === id) openTicket(id);
    }).catch(err => console.warn('[ticket-detail] load failed:'));
  }
  if(COMPOSE_TAB==='reply'&&t.aiDraft&&personalDraftReady(id,'reply'))hydrateSharedAiDraft(id,t.aiDraft);
  // Real-time presence — heartbeat starts on first open and re-paints
  // chips on every re-render. No-ops for demo personas (no _uuid) so
  // the localStorage-only flow stays untouched.
  if (t._uuid && SESSION?.userId) startPresence('ticket', t._uuid);
  const cust = CUSTOMERS.find(c => c.id === t.customerId);
  const otherTickets = TICKETS.filter(x => x.customerId === t.customerId && x.id !== id && !x.mergedInto)
    .sort((a, b) => ticketDateMs(b, 'created') - ticketDateMs(a, 'created'));
  const snoozeBanner = (t.snoozedUntil && new Date(t.snoozedUntil).getTime() > Date.now()) ? `
    <div style="margin:0 0 10px;padding:8px 12px;background:var(--off2);border:1px solid var(--rule2);border-radius:var(--r);font-size:11px;color:var(--ink2);display:flex;align-items:center;gap:8px">
      <span style="font-size:14px">💤</span>
      <span style="font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--ink3)">Snoozed</span>
      <span style="color:var(--ink2)">${window.escHtml(formatSnoozeUntil(t.snoozedUntil))}</span>
      ${t.snoozeReason ? `<span style="color:var(--ink3);font-style:italic">· ${window.escHtml(t.snoozeReason)}</span>` : ''}
      <button class="btn btn-sm" style="margin-left:auto" data-action="td.unsnooze" data-ticket-id="${window.escAttr(t.id)}">Wake up</button>
    </div>` : '';
  const mergedFromIds = (t.mergedFrom || []);
  const mergedBanner = t.mergedInto ? `
    <div style="margin:0 0 10px;padding:8px 12px;background:var(--purple-lt);border:1px solid var(--purple);border-radius:var(--r);font-size:11px;color:var(--purple);display:flex;align-items:center;gap:8px">
      <span style="font-weight:600;text-transform:uppercase;letter-spacing:.06em">Merged duplicate</span>
      <span style="color:var(--ink2)">→</span>
      <span class="link" data-action="td.openTicket" data-ticket-id="${window.escAttr(t.mergedInto)}" style="color:var(--purple);font-weight:500">${window.escHtml(t.mergedInto)}</span>
      <span style="color:var(--ink3);font-family:'DM Mono',monospace;font-size:10px">on ${window.escHtml(t.mergedAt || '—')}</span>
      <button class="btn btn-sm" style="margin-left:auto" data-action="td.unmerge" data-ticket-id="${window.escAttr(t.id)}">Un-merge</button>
    </div>` : '';
  const mergedFromBlock = mergedFromIds.length ? `
    <div class="ts-section">
      <div class="ts-heading">Merged duplicates (${mergedFromIds.length})</div>
      ${mergedFromIds.map(mid => {
        const m = TICKETS.find(x => x.id === mid);
        if (!m) return '';
        return `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:6px 0;border-bottom:1px solid var(--rule)">
            <div style="flex:1;min-width:0;cursor:pointer" data-action="td.openTicket" data-ticket-id="${window.escAttr(mid)}">
              <div style="font-size:11.5px;color:var(--ink2);line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${window.escHtml(m.subject)}</div>
              <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
                <span class="tag" style="font-size:9px;background:var(--purple-lt);color:var(--purple);border:1px solid var(--purple)">merged</span>
                <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3)">${window.escHtml(mid)} · ${window.escHtml(m.mergedAt || '—')}</span>
              </div>
            </div>
          </div>`;
      }).join('')}
    </div>` : '';
  const csatScore = cust ? TICKETS.filter(x=>x.customerId===cust.id&&x.csat).reduce((a,x)=>a+x.csat,0) / (TICKETS.filter(x=>x.customerId===cust.id&&x.csat).length||1) : 0;
  const csatColor = csatScore >= 4 ? 'var(--green)' : csatScore >= 3 ? 'var(--blue)' : 'var(--red)';
  const csatPct = Math.round((csatScore/5)*100);
  const circumference = 2*Math.PI*18;
  const dash = (csatPct/100)*circumference;


  const times = getTicketTimes(t);
  const timeBlock = `
    <div class="ts-section">
      <div class="ts-heading">Timing</div>
      <div class="ts-row"><span class="ts-key">Created</span><span class="ts-val">${times.created}</span></div>
      <div class="ts-row"><span class="ts-key">Age</span><span class="ts-val">${times.age}</span></div>
      <div class="ts-row"><span class="ts-key">First response</span><span class="ts-val">${times.firstResp}</span></div>
      <div class="ts-row"><span class="ts-key">Last update</span><span class="ts-val">${times.lastUpdate}</span></div>
      ${t.attachments && t.attachments.length ? `<div class="ts-row"><span class="ts-key">Attachments</span><span class="ts-val"><span class="link" data-permission="tickets.attach" data-action="td.showAttach" data-ticket-id="${window.escAttr(id)}">${t.attachments.length}</span></span></div>` : ''}
    </div>`;

  // SLA evaluation block — computed live from policies + ticket timing.
  const sla = computeTicketSLA(t);
  const slaColor = s => s === 'breach' ? 'var(--red)' : s === 'warn' ? 'var(--amber)' : s === 'snoozed' ? 'var(--ink3)' : 'var(--green)';
  const slaBar = (used, total, status) => {
    const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
    return `<div style="height:5px;background:var(--off2);border-radius:3px;overflow:hidden;margin-top:4px"><div style="height:100%;background:${slaColor(status)};width:${pct}%;transition:width .25s"></div></div>`;
  };
  const bhActive = BUSINESS_HOURS.enabled;
  const bhPaused = bhActive && !isWithinBusinessHours(new Date());
  const slaBlock = `
    <div class="ts-section">
      <div class="ts-heading">SLA${bhPaused ? ' <span style="font-weight:400;text-transform:none;letter-spacing:0;color:var(--ink3);font-size:10px;font-style:italic;margin-left:4px">· paused (outside hours)</span>' : ''}</div>
      ${sla.isClosed ? '<div>SLA does not apply to tickets closed without resolution.</div>' : sla.policy ? `
        <div class="ts-row"><span class="ts-key">Policy</span><span class="ts-val"><span class="link" data-action="td.navTo" data-target="sla">${window.escHtml(sla.policy.name)}</span></span></div>
        ${bhActive ? `<div class="ts-row"><span class="ts-key">Hours</span><span class="ts-val"><span class="link" data-action="td.navTo" data-target="business-hours">Business hours</span></span></div>` : ''}
        <div style="margin-top:10px">
          <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--ink2)">
            <span>First response</span>
            <span style="color:${slaColor(sla.firstResponseStatus)};font-weight:500;text-transform:uppercase;font-size:10px;letter-spacing:.06em">${window.escHtml(sla.firstResponseStatus)}</span>
          </div>
          <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3);margin-top:2px">${fmtSLAMinutes(sla.firstRespMin != null ? sla.firstRespMin : sla.elapsedMin)} ${sla.firstRespMin != null ? 'taken' : 'so far'} · target ${fmtSLAMinutes(sla.policy.firstResponseMin)}</div>
          ${slaBar(sla.firstRespMin != null ? sla.firstRespMin : sla.elapsedMin, sla.policy.firstResponseMin, sla.firstResponseStatus)}
        </div>
        <div style="margin-top:10px">
          <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--ink2)">
            <span>Resolution</span>
            <span style="color:${slaColor(sla.resolutionStatus)};font-weight:500;text-transform:uppercase;font-size:10px;letter-spacing:.06em">${sla.isResolved ? 'resolved' : window.escHtml(sla.resolutionStatus)}</span>
          </div>
          <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3);margin-top:2px">${fmtSLAMinutes(sla.elapsedMin)} elapsed · target ${fmtSLAMinutes(sla.policy.resolutionMin)}</div>
          ${slaBar(sla.elapsedMin, sla.policy.resolutionMin, sla.isResolved ? 'ok' : sla.resolutionStatus)}
        </div>
      ` : `<div style="font-size:11px;color:var(--ink3);font-style:italic">No active policy matches this ticket. Configure one in <span class="link" data-action="td.navTo" data-target="sla">SLA Policies</span>.</div>`}
    </div>`;

  const summarizing = t.aiSummary && t.aiSummary.summarizing;
  const summary = t.aiSummary && !t.aiSummary.summarizing ? t.aiSummary : null;
  const summaryStale = handoverStale(t,summary);
  const aiSummaryBlock = summarizing ? `
    <div class="ts-section">
      <div class="ts-heading">AI handover <span style="font-weight:400;text-transform:none;letter-spacing:0;color:var(--purple);font-size:10px;font-style:italic;margin-left:4px">generating…</span></div>
      <div style="font-size:11px;color:var(--ink3);font-style:italic">Preparing the internal handover…</div>
    </div>` : (summary ? `
    <div class="ts-section">
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-bottom:8px">
        <div class="ts-heading" style="margin:0">AI handover${summaryStale ? '<span class="ts-stale-badge">Outdated</span>' : ''}</div>
        <span style="display:flex;gap:10px">
          <button class="btn btn-sm" data-action="td.summarize" data-ticket-id="${window.escAttr(id)}">Refresh</button>
          <button class="btn btn-sm" aria-label="Clear handover" data-action="td.clearSummary" data-ticket-id="${window.escAttr(id)}">×</button>
        </span>
      </div>
      ${summary.error ? `<div style="font-size:11px;color:var(--red);font-style:italic">${window.escHtml(summary.error)}</div>` : `
        <p style="font-size:11px">${summaryStale?'The conversation or ticket details changed. Refresh before relying on this handover.':'Internal AI summary. Check the conversation before acting.'}</p>
        ${summary.truncated?'<p style="font-size:11px">Only the latest messages are included. Check earlier context too.</p>':''}
        <div style="font-size:12px;color:var(--ink);line-height:1.5;margin-bottom:8px">${window.escHtml(summary.tldr || '')}</div>
        ${summary.issue ? `<div style="font-size:11px;color:var(--ink2);line-height:1.5;margin-bottom:4px"><strong style="color:var(--purple);text-transform:uppercase;font-size:10px;letter-spacing:.06em">Issue · </strong>${window.escHtml(summary.issue)}</div>` : ''}
        ${summary.done ? `<div style="font-size:11px;color:var(--ink2);line-height:1.5;margin-bottom:4px"><strong style="color:var(--green);text-transform:uppercase;font-size:10px;letter-spacing:.06em">Done · </strong>${window.escHtml(summary.done)}</div>` : ''}
        ${summary.next ? `<div style="font-size:11px;color:var(--ink2);line-height:1.5;margin-bottom:4px"><strong style="color:var(--amber);text-transform:uppercase;font-size:10px;letter-spacing:.06em">Next · </strong>${window.escHtml(summary.next)}</div>` : ''}
        <div style="font-size:12px;margin-top:8px"><strong>Unanswered questions</strong>${summary.unanswered?.length?`<ul>${summary.unanswered.map(v=>`<li>${window.escHtml(v)}</li>`).join('')}</ul>`:'<p>None identified. Verify against the conversation.</p>'}</div>
        <div style="font-size:12px;margin-top:8px"><strong>Proposed next steps</strong>${summary.nextSteps?.length?`<ol>${summary.nextSteps.map(v=>`<li>${window.escHtml(v)}</li>`).join('')}</ol>`:'<p>Review the conversation before deciding.</p>'}</div>
        <p style="font-size:11px">Copy for an internal handover ${copyButton(handoverText(t),'internal handover')}</p>
        <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3);margin-top:6px">covered ${summary.coveredMsgCount || 0} msg${summary.coveredMsgCount === 1 ? '' : 's'} · ${window.escHtml((summary.generatedAt || '').slice(0, 16).replace('T', ' '))}</div>
      `}
    </div>` : '');

  const followers = t.followers || [];
  const watching = SESSION ? followers.includes(SESSION.name) : false;
  const followerAvatars = followers.map(name => {
    const ag = AGENTS.find(a => a.name === name);
    const initials = ag ? ag.initials : (name.split(/\s+/).map(w => w[0]).join('').slice(0,2).toUpperCase());
    return `<div title="${window.escAttr(name)}" style="width:22px;height:22px;border-radius:50%;background:var(--ink);display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:600;color:#fff;flex-shrink:0;margin-left:-6px;border:2px solid var(--off)">${initials}</div>`;
  }).join('');
  const followersBlock = `
    <div class="ts-section">
      <div class="ts-heading">Followers (${followers.length})</div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div style="display:flex;padding-left:6px">${followerAvatars || '<span style="font-size:11px;color:var(--ink3)">No followers yet</span>'}</div>
        <button class="btn btn-sm" data-action="td.toggleWatch" data-ticket-id="${window.escAttr(id)}">${watching ? 'Unfollow' : 'Follow'}</button>
      </div>
    </div>`;

  const kbSuggestions = getSuggestedKB(t);
  const kbBlock = kbSuggestions.length ? `
    <div class="ts-section">
      <div class="ts-heading">Suggested KB</div>
      ${kbSuggestions.map(a => `
        <div data-action="td.openKB" data-kb-id="${window.escAttr(a.id)}" style="padding:8px 10px;border:1px solid var(--rule);border-radius:var(--r);cursor:pointer;margin-bottom:5px;background:var(--off2);transition:all .15s" onmouseover="this.style.borderColor='var(--purple)'" onmouseout="this.style.borderColor='var(--rule)'">
          <div style="font-size:10px;color:var(--purple);text-transform:uppercase;letter-spacing:.04em;font-weight:600;margin-bottom:2px">${window.escHtml(a.category)}</div>
          <div style="font-size:12px;color:var(--ink);font-weight:500;line-height:1.3">${window.escHtml(a.title)}</div>
        </div>`).join('')}
    </div>` : '';

  // External-KB suggestions are fetched lazily and cached by ticket id. The
  // sidebar shows a loading shimmer first paint, then the results on the
  // re-render. If the integration is disabled the whole block stays hidden.
  let extKbBlock = '';
  if (KB_INTEGRATION.enabled) {
    const cache = KB_TICKET_CACHE.get(t.id);
    if (cache === undefined) setTimeout(() => refreshTicketKbSuggestions(t.id), 0);
    const head = `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <div class="ts-heading" style="margin:0">External KB</div>
        <span class="link" data-action="td.refreshKB" data-ticket-id="${window.escAttr(t.id)}" style="font-size:11px">Refresh</span>
      </div>`;
    let body = '';
    if (!cache || cache.loading) body = '<div style="font-size:11px;color:var(--ink3);font-style:italic">Searching your KB…</div>';
    else if (cache.error)        body = `<div style="font-size:11px;color:var(--red);font-style:italic">${window.escHtml(cache.error)}</div>`;
    else if (!cache.articles.length) body = '<div style="font-size:11px;color:var(--ink3);font-style:italic">No matching articles.</div>';
    else body = cache.articles.map(a => {
      // External URL goes into an href, so escape with escHtml (handles ", &,
      // <, >). Also restrict to http(s) so a malicious KB can't ship a
      // javascript: link that runs on click.
      const safeUrl = (typeof a.url === 'string' && /^https?:\/\//i.test(a.url.trim())) ? a.url.trim() : '';
      return `
      <div style="padding:8px 10px;border:1px solid var(--rule);border-radius:var(--r);margin-bottom:5px;background:var(--off2)">
        ${safeUrl ? `<a href="${window.escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="font-size:12px;color:var(--ink);font-weight:500;text-decoration:none;line-height:1.3">${window.escHtml(a.title)} ↗</a>` : `<div style="font-size:12px;color:var(--ink);font-weight:500;line-height:1.3">${window.escHtml(a.title)}</div>`}
        ${a.body ? `<div style="font-size:11px;color:var(--ink3);margin-top:4px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${window.escHtml(String(a.body).slice(0, 200))}</div>` : ''}
      </div>`;
    }).join('');
    extKbBlock = `<div class="ts-section">${head}${body}</div>`;
  }

  const totalTimeMin    = ticketTotalMinutes(t);
  const billableTimeMin = ticketBillableMinutes(t);
  const recentTime      = (t.timeEntries || []).slice(0, 4);
  const timeLogBlock = `
    <div class="ts-section">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <div class="ts-heading" style="margin:0">Time logged${totalTimeMin ? ` · ${window.fmtMinutes(totalTimeMin)}` : ''}</div>
        <span class="link" data-action="td.logTime" data-ticket-id="${window.escAttr(id)}" style="font-size:11px">+ Log time</span>
      </div>
      ${totalTimeMin ? `
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--ink2);margin-bottom:8px">
          <span>Total <strong style="color:var(--ink)">${window.fmtMinutes(totalTimeMin)}</strong></span>
          <span>Billable <strong style="color:${billableTimeMin === totalTimeMin ? 'var(--ink)' : 'var(--amber)'}">${window.fmtMinutes(billableTimeMin)}</strong></span>
        </div>
        ${recentTime.map(e => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:6px 0;border-bottom:1px solid var(--rule)">
            <div style="flex:1;min-width:0">
              <div style="font-size:11.5px;color:var(--ink);font-weight:500">${window.fmtMinutes(e.minutes)}${e.billable === false ? ' <span style="color:var(--ink3);font-weight:400;font-size:10px">· non-billable</span>' : ''}</div>
              ${e.note ? `<div style="font-size:11px;color:var(--ink2);font-style:italic;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">"${window.escHtml(e.note)}"</div>` : ''}
              <div style="font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3);margin-top:2px">${window.escHtml(e.agent)} · ${window.escHtml(e.ts)}</div>
            </div>
            <button data-action="td.removeTime" data-ticket-id="${window.escAttr(id)}" data-entry-id="${window.escAttr(e.id)}" style="background:transparent;border:none;color:var(--ink3);cursor:pointer;font-size:14px;padding:4px 6px;line-height:1" onmouseover="this.style.color='var(--red)'" onmouseout="this.style.color='var(--ink3)'" title="Remove entry">×</button>
          </div>`).join('')}
      ` : `<div style="font-size:11px;color:var(--ink3);text-align:center;padding:8px 0">No time logged yet</div>`}
    </div>`;

  const linkedIds = t.linked || [];
  const linkedBlock = `
    <div class="ts-section">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <div class="ts-heading" style="margin:0">Linked tickets (${linkedIds.length})</div>
        <span style="display:flex;gap:10px">
          <span class="link" data-action="td.linkTicket" data-ticket-id="${window.escAttr(id)}" style="font-size:11px">+ Link</span>
          ${t.mergedInto ? '' : `<span class="link" data-action="td.mergeTicket" data-ticket-id="${window.escAttr(id)}" style="font-size:11px">↩ Merge</span>`}
        </span>
      </div>
      ${linkedIds.length ? linkedIds.map(linkedId => {
        const lt = TICKETS.find(x => x.id === linkedId);
        if (!lt) return '';
        return `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:7px 0;border-bottom:1px solid var(--rule)">
            <div style="flex:1;min-width:0;cursor:pointer" data-action="td.openTicket" data-ticket-id="${window.escAttr(linkedId)}">
              <div style="font-size:11.5px;color:var(--ink2);line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${window.escHtml(lt.subject)}</div>
              <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
                <span class="tag tag-${lt.status}" style="font-size:9px">${window.escHtml(statusLabel(lt))}</span>
                <span style="font-family:'DM Mono',monospace;font-size:10px;color:var(--ink3)">${window.escHtml(linkedId)}</span>
              </div>
            </div>
            <button data-action="td.unlink" data-ticket-id="${window.escAttr(id)}" data-linked-id="${window.escAttr(linkedId)}" style="background:transparent;border:none;color:var(--ink3);cursor:pointer;font-size:14px;padding:4px 6px;flex-shrink:0;line-height:1" onmouseover="this.style.color='var(--red)'" onmouseout="this.style.color='var(--ink3)'" title="Unlink">×</button>
          </div>`;
      }).join('') : '<div style="font-size:11px;color:var(--ink3);text-align:center;padding:8px 0">No linked tickets</div>'}
    </div>`;

  const eventColors = { status:'var(--cyan)', priority:'var(--amber)', agent:'var(--purple)', tag:'var(--green)', system:'var(--ink3)' };
  const events = getTicketEvents(t);
  const activityBlock = events.length ? `
    <div class="ts-section">
      <div class="ts-heading">Activity (${events.length})</div>
      ${t._uuid ? `<button class="btn" data-action="td.savedActivity" data-ticket-uuid="${window.escAttr(t._uuid)}">View all activity</button>` : ''}
      <div style="max-height:240px;overflow-y:auto;margin-right:-4px;padding-right:4px">
        ${events.slice(0, 12).map(e => `
          <div style="display:flex;gap:8px;padding:6px 0;border-bottom:1px solid var(--rule)">
            <div style="width:6px;height:6px;border-radius:50%;background:${eventColors[e.type] || 'var(--ink4)'};margin-top:5px;flex-shrink:0"></div>
            <div style="flex:1;min-width:0">
              <div style="font-size:11px;color:var(--ink2);line-height:1.4;word-break:break-word">${window.escHtml(e.details)}</div>
              <div style="font-size:10px;color:var(--ink3);font-family:'DM Mono',monospace;margin-top:2px">${e.author === 'System' ? '' : window.escHtml(e.author) + ' · '}${window.escHtml(e.ts)}</div>
            </div>
          </div>`).join('')}
      </div>
    </div>` : '';

  const threadOn = !!t.translateThread;
  t.translationError = conversationTranslationError(t);
  const msgsHtml = t.msgs.map((m, i) => {
    let bodyText = m.t;
    let bodyNote = '';

    const showingTranslation = threadOn && hasMessageTranslation(m);
    if (showingTranslation) {
      bodyText = m.translation;
      bodyNote = `<div class="ticket-message-language">Translated to ${window.escHtml(AGENT_PREFERRED_LANG)}</div>`;
    } else if (threadOn && ['customer', 'agent', 'note', 'ai'].includes(m.r) && String(m.t || '').trim()) {
      bodyNote = messageTranslationError(t, m, i)
        ? '<div class="ticket-message-language">Translation unavailable. Original shown.</div>'
        : '<div class="ticket-message-language">Original shown until translation is ready.</div>';
    } else if (['agent', 'note'].includes(m.r) && m.tOriginal) {
      bodyText = m.tOriginal;
      bodyNote = `<div class="ticket-message-language">Sent in ${window.escHtml(m.translatedTo || 'the customer language')} · <span class="link" data-action="td.showSentText" data-ticket-id="${window.escAttr(id)}" data-msg-idx="${i}">View sent text</span></div>`;
    }

    const plainBody = m.r === 'note'
      ? renderTextWithMentions(bodyText)
      : window.escHtml(bodyText).replace(/\n/g, '<br>');
    // Original and translated email HTML share the sandboxed renderer.
    // Notes, plain-text mail and outgoing originals remain escaped text.
    const translatedRich = showingTranslation && m.translationHtml;
    const showRich = !!m.html && !showingTranslation && bodyText === m.t;
    const bodyHtml = translatedRich
      ? renderMessageBody({ ...m, html: m.translationHtml }, id, i, plainBody)
      : showRich ? renderMessageBody(m, id, i, plainBody) : plainBody;
    const attachHtml = renderAttachmentChips(m.attachments,t._uuid);
    const sentimentBadge = m.r === 'customer' ? renderSentimentBadge(m.sentiment) : '';
    return `
    <div class="msg msg-${m.r}">
      <div class="msg-from">${window.escHtml(m.from)} ${m.r==='ai'?'<span class="ai-mark">AI</span>':''} ${m.r==='note'?'<span class="note-mark">Note</span>':''}${sentimentBadge}<span class="message-time">${window.escHtml(messageTime(m))}</span></div>
      ${renderEmailDetails(m, cust, i)}
      ${renderEmptyEmailNotice(m)}
      ${m.r === 'note' ? `<div id="ticket-note-${window.escAttr(id)}-${i}">${bodyHtml}${bodyNote}</div>` : bodyHtml}
      ${attachHtml}
      ${t._uuid && !t.mergedInto ? renderEmailRetry(m) : ''}
      ${t._uuid && !t.mergedInto && m._uuid && m.downloadableEmail ? `<button type="button" class="btn btn-sm" data-action="emailDownload.open" data-ticket-id="${window.escAttr(id)}" data-message-id="${window.escAttr(m._uuid)}">Download email</button><button type="button" class="btn btn-sm" data-action="emailForward.open" data-ticket-id="${window.escAttr(id)}" data-message-id="${window.escAttr(m._uuid)}">Forward</button>` : ''}
      ${m.r === 'note' ? '' : bodyNote}
      ${m.r === 'note' && window.isAdmin() && !t.mergedInto ? `<button type="button" class="btn btn-sm" data-action="td.editNote" data-ticket-id="${window.escAttr(id)}" data-note-id="${window.escAttr(m._uuid || '')}" data-msg-idx="${i}">Edit note</button><button type="button" class="btn btn-sm" data-action="td.noteHistory" data-ticket-id="${window.escAttr(id)}" data-note-id="${window.escAttr(m._uuid || '')}" data-msg-idx="${i}">View edit history</button>` : ''}
      ${m.internalReview ? renderReplyReview(id, m.internalReview, true) : ''}
      ${m.r === 'agent' && t._uuid && window.isAdmin() ? `<button class="btn btn-sm" data-action="td.saveTemplate" data-ticket-id="${window.escAttr(id)}" data-msg-idx="${i}">Save as template</button>` : ''}
    </div>`;
  }).join('');

  // Thread translation toolbar — sits above the message thread
  const langOptions = TRANSLATOR_LANGS.map(l => `<option value="${l}" ${t.customerLanguageManual && t.detectedCustomerLang===l?'selected':''}>${l}</option>`).join('');
  const threadBarHtml = `
    <div class="ticket-thread-tools">
      <strong>Conversation</strong>
      <div class="ticket-language-toggle" role="group" aria-label="Conversation language">
        <button class="btn btn-sm" aria-pressed="${!threadOn}" data-action="td.originalConversation" data-ticket-id="${window.escAttr(id)}">Original</button>
        <button class="btn btn-sm" aria-pressed="${threadOn}" data-action="td.translatedConversation" data-ticket-id="${window.escAttr(id)}">${window.escHtml(AGENT_PREFERRED_LANG)}</button>
      </div>
      <details class="ticket-popover ticket-language" ${layout.languageOpen ? 'open' : ''}>
      <summary class="btn btn-sm"><span id="reply-language-${id}" role="status" aria-live="polite">${window.escHtml(outgoingLanguageStatus(t))}</span> · Change</summary>
      <div class="ticket-popover-panel">
      <span id="customer-language-${id}" role="status" aria-live="polite">${window.escHtml(customerLanguageStatus(t))}</span>
      <button id="retry-language-${id}" class="btn btn-sm" data-action="td.retryCustomerLanguage" data-ticket-id="${window.escAttr(id)}" ${t.detectedCustomerLang || t.detectingCustomerLanguage ? 'hidden' : ''}>Retry detection</button>
      <label class="reply-language-choice">Customer language
        <select id="customer-language-select-${id}" aria-describedby="translation-availability-${id}" class="filter-select" aria-label="Customer language" data-change-action="td.setCustomerLang" data-ticket-id="${window.escAttr(id)}"><option value="">Detect automatically</option>${langOptions}</select>
      </label>
      <p id="translation-availability-${id}" role="status"></p>
      <label class="auth-check" style="margin:0">
        <input type="checkbox" ${t.autoTranslateReplies?'checked':''} data-change-action="td.toggleAutoTranslate" data-ticket-id="${window.escAttr(id)}">
        <span>Send replies in customer language</span>
      </label>
      <p>Saved translations are reused until sign-out. Language checks and built-in translation use no AI credit.</p>
      </div>
      </details>
      ${t.msgs.length ? `<button type="button" class="btn btn-sm ticket-jump-latest" data-action="td.jumpToLatest" data-ticket-id="${window.escAttr(id)}" aria-controls="thread-${window.escAttr(id)}">Jump to latest</button>` : ''}
      <button class="btn btn-sm" data-action="tl.details" data-ticket-id="${window.escAttr(id)}" aria-controls="ticket-details-${id}" aria-expanded="false">Details</button>
    </div>
    <div class="ticket-translation-notice" role="status" aria-live="polite" ${!t.translatingThread && !t.translationError && !t.subjectTranslation?.translationCacheWarning && !(threadOn && t.subjectTranslation?.translationFlagged) && !(t.msgs || []).some(m => m.translationCacheWarning || (threadOn && m.translationFlagged)) ? 'hidden' : ''}>
      ${t.translatingThread ? 'Preparing translations… You can switch to Original while this finishes.' : t.translationError ? window.escHtml(t.translationError) : ''}
      ${t.translationError && threadOn ? `<button class="btn btn-sm" data-action="td.translatedConversation" data-ticket-id="${window.escAttr(id)}">Retry translation</button>` : ''}
      ${t.subjectTranslation?.translationCacheWarning || (t.msgs || []).some(m => m.translationCacheWarning) ? '<span>Could not save translations in this browser. Reloading translates them again.</span>' : ''}
      ${threadOn && (t.subjectTranslation?.translationFlagged || (t.msgs || []).some(m => m.translationFlagged)) ? '<span>Part of this translation did not pass an automatic check. Compare amounts, names and links with Original.</span>' : ''}
    </div>`;

  // Sentiment backfill nudge — only when this is a real (api-backed)
  // ticket AND it has at least one customer message that hasn't been
  // scored yet. Demo personas + already-scored tickets never see it.
  const unscoredCount = t._uuid
    ? (t.msgs || []).filter(m => m.r === 'customer' && !m.sentiment && (m.t || '').trim()).length
    : 0;
  const sentimentBackfillBar = unscoredCount > 0 ? `
    <div style="padding:6px 14px;border-bottom:1px solid var(--rule);background:var(--off2);display:flex;align-items:center;gap:10px;font-size:11px;color:var(--ink3)">
      <span>${unscoredCount} customer message${unscoredCount === 1 ? '' : 's'} not yet scored for sentiment.</span>
      <button class="btn btn-sm" data-permission="tools.ai" data-action="td.backfillSentiment" data-ticket-id="${window.escAttr(id)}" style="margin-left:auto">Score now</button>
    </div>` : '';

  const main = document.getElementById('main-area');
  // Capture the message and offset, since HTML email heights change while loading.
  const prevThread = document.getElementById('thread-' + id);
  const keepScroll = captureMessageScroll(prevThread);
  const currentTicketUrl = ticketUrl(t.id);
  main.innerHTML = `
    <div class="page ticket-page" id="ticket-page-${id}" data-ticket-id="${window.escAttr(id)}" data-compose-mode="${layout.mode}" ${focusComposer ? 'data-focus-composer="true" ' : ''}data-details="${layout.details}" data-details-before-expand="${layout.detailsBeforeExpand}" data-reply-size="${layout.replySize}">
      <div class="topbar ticket-topbar">
        <div class="tb-breadcrumb">
          <button class="ticket-back" data-action="td.openTicketsList">Tickets</button>
          <span class="tb-sep">/</span>
          <span style="color:var(--ink);font-weight:500">${window.escHtml(t.id)}</span>${copyButton(t.id, 'ticket number')}
          ${currentTicketUrl ? `<a class="ticket-copy-link" href="${window.escAttr(currentTicketUrl)}" data-action="copy.value" data-copy-value="${window.escAttr(currentTicketUrl)}" aria-label="${window.escAttr(`Copy link to ticket ${t.id}`)}">Copy link</a>` : ''}
          <div class="ticket-subject"><span id="ticket-subject-${id}">${window.escHtml(threadOn && hasSubjectTranslation(t) ? t.subjectTranslation.translation : t.subject)}</span> <button type="button" class="btn btn-sm" data-action="td.editSubject" data-ticket-id="${window.escAttr(id)}" aria-label="Edit subject" title="Edit subject">✎</button></div>
          <span class="ticket-header-actions">
            <div id="presence-chips" class="presence-chips" aria-label="Agents viewing this ticket"></div>
            <button class="btn btn-sm" data-action="td.prev" aria-label="Previous ticket">← Prev</button>
            <button class="btn btn-sm" data-action="td.next" aria-label="Next ticket">Next →</button>
            <details class="ticket-popover ticket-more">
              <summary class="btn btn-sm">More ▾</summary>
              <div class="ticket-popover-panel">
            ${!t.mergedInto ? (CUSTOMERS.find(c => c.id === t.customerId)?.isSpam
              ? `<button class="btn btn-sm" data-action="td.unmarkSpam" data-ticket-id="${window.escAttr(id)}" title="Stop filtering this contact’s future emails; old spam tickets stay closed">Unmark contact as spam</button>`
              : `<button class="btn btn-sm" data-permission="customers.spam tickets.close" data-action="td.quickStatus" data-ticket-id="${window.escAttr(id)}" data-status="spam" title="Close as spam and filter future emails from this contact">Mark as spam</button>`) : ''}
            ${t._uuid && !t.mergedInto ? `<button type="button" class="btn btn-sm" data-action="emailDownload.open" data-ticket-id="${window.escAttr(id)}">Download thread</button>` : ''}
            ${t.status !== 'closed' && !t.mergedInto ? `<button class="btn btn-sm" data-action="td.quickStatus" data-ticket-id="${window.escAttr(id)}" data-status="closed">Close without resolution</button>` : ''}
            ${t.mergedInto ? '' : `<button class="btn btn-sm" data-action="td.summarize" data-ticket-id="${window.escAttr(id)}" title="Generate an AI summary of this ticket"${summarizing ? ' disabled' : ''}>${summarizing ? '⏳' : '📝'} Summarize</button>`}
            ${t.mergedInto ? '' : `<button class="btn btn-sm" data-action="td.macroModal" data-ticket-id="${window.escAttr(id)}" title="Apply a macro">⚡ Macro</button>`}
            ${t.mergedInto ? '' : `<button class="btn btn-sm" data-action="td.runRules" data-ticket-id="${window.escAttr(id)}" title="Auto-assign by rules">⇄ Run rules</button>`}
            ${t.status !== 'escalated' && !['resolved', 'closed'].includes(t.status) ? `<button class="btn btn-sm" data-action="td.quickStatus" data-ticket-id="${window.escAttr(id)}" data-status="escalated">Escalate</button>` : ''}
            ${!['resolved', 'closed'].includes(t.status) ? (t.snoozedUntil
              ? `<button class="btn btn-sm" data-action="td.unsnooze" data-ticket-id="${window.escAttr(id)}" title="Wake the ticket up now">💤 Wake up</button>`
              : `<button class="btn btn-sm" data-action="td.snooze" data-ticket-id="${window.escAttr(id)}" title="Pause SLA until a chosen time">💤 Snooze</button>`) : ''}
                <button class="btn btn-sm" data-action="td.gdprModal" data-ticket-id="${window.escAttr(id)}">Privacy / GDPR</button>
                ${(can('tickets.delete') || (SESSION?.permissionsLegacy || !SESSION?.permissions) && isTicketBlank(t)) ? `<button class="btn btn-sm btn-danger" data-action="td.deleteTicket" data-blank-ticket="${isTicketBlank(t)}" data-ticket-id="${window.escAttr(id)}">Delete ticket</button>` : ''}
              </div>
            </details>
            ${!['resolved', 'closed'].includes(t.status)
              ? `<button class="btn btn-sm btn-solid" data-action="td.quickStatus" data-ticket-id="${window.escAttr(id)}" data-status="resolved">Resolve</button>`
              : `<button class="btn btn-sm" data-action="td.quickStatus" data-ticket-id="${window.escAttr(id)}" data-status="open">Reopen</button>`}
          </span>
        </div>
      </div>
      <div class="ticket-heading">
        ${mergedBanner}
        ${snoozeBanner}
        <div class="ticket-metadata">
          ${renderTicketInbox(t)}
          <label class="ticket-inline-property ticket-inline-status" data-status="${window.escAttr(t.status)}">
            <span class="ticket-status-dot" aria-hidden="true"></span>
            <select aria-label="Ticket status" title="${statusOptionsState().ready ? 'Choose a ticket status' : 'Status options unavailable. Reload to try again.'}" ${!statusOptionsState().ready ? 'disabled' : ''} data-permission="${['closed','resolved'].includes(t.status) ? 'tickets.edit tickets.close' : 'tickets.edit'}" data-change-action="td.setStatus" data-ticket-id="${window.escAttr(id)}">${statusSelectOptions(selectedStatus(t))}</select>
          </label>
          <label class="ticket-inline-property ticket-inline-priority" data-priority="${window.escAttr(t.priority)}">
            <span aria-hidden="true">⚑</span>
            <select aria-label="Ticket priority" data-permission="tickets.edit" data-change-action="td.setPriority" data-ticket-id="${window.escAttr(id)}">
              ${['low','normal','high','urgent'].map(p => `<option value="${p}"${t.priority === p ? ' selected' : ''}>${p.charAt(0).toUpperCase() + p.slice(1)}</option>`).join('')}
            </select>
          </label>
          ${renderTagControls(id)}
        </div>
      </div>
      <div class="ticket-layout">
        <div class="ticket-main">
          ${threadBarHtml}
          <div id="ticket-close-reminder" data-ticket-id="${window.escAttr(id)}" tabindex="-1" aria-label="Ticket close reminder">${closeReminder(t)}</div>
          <div class="thread" id="thread-${id}">${msgsHtml}</div>
          <div class="composer-resizer" role="separator" tabindex="0" aria-label="Resize reply area" aria-orientation="horizontal" aria-controls="composer-body-${id}" aria-valuemin="35" aria-valuemax="85" aria-valuenow="${layout.replySize}" title="Drag or use arrow keys to resize the reply area" data-ticket-id="${window.escAttr(id)}"></div>
          <div class="composer" data-compose-tab="${COMPOSE_TAB}">
            <div id="presence-banner"></div>
            <div class="composer-launcher">
              <button class="btn btn-sm btn-solid" data-action="td.setComposeTab" data-ticket-id="${window.escAttr(id)}" data-tab="reply" data-compose-launch aria-controls="composer-body-${id}" aria-expanded="${layout.mode !== 'read'}">${replyLabel(t)}${loadDraft(id, 'reply') ? ' · draft' : ''}</button>
              <button class="btn btn-sm" data-action="td.setComposeTab" data-ticket-id="${window.escAttr(id)}" data-tab="note" data-compose-launch aria-controls="composer-body-${id}" aria-expanded="${layout.mode !== 'read'}">Internal note${loadDraft(id, 'note') ? ' · draft' : ''}</button>
              <span class="composer-launch-hint">${pendingAttachmentIds(id).length ? `${pendingAttachmentIds(id).length} ${pendingAttachmentIds(id).length === 1 ? 'attachment' : 'attachments'} ready` : ''}</span>
            </div>
            <div class="composer-tabs">
              <button class="ctab ${COMPOSE_TAB==='reply'?'active':''}" aria-pressed="${COMPOSE_TAB==='reply'}" data-action="td.setComposeTab" data-ticket-id="${window.escAttr(id)}" data-tab="reply">${replyLabel(t)}</button>
              <button class="ctab ${COMPOSE_TAB==='note'?'active':''}" aria-pressed="${COMPOSE_TAB==='note'}" data-action="td.setComposeTab" data-ticket-id="${window.escAttr(id)}" data-tab="note">Internal note</button>
              <span class="composer-view-actions">
                <button class="btn btn-sm" data-action="tl.minimise" data-ticket-id="${window.escAttr(id)}">Minimise</button>
                <button class="btn btn-sm" data-action="tl.expand" data-ticket-id="${window.escAttr(id)}" aria-expanded="${layout.mode === 'expanded'}">${layout.mode === 'expanded' ? 'Restore' : 'Expand'}</button>
              </span>
            </div>
            <div class="composer-body" id="composer-body-${id}">
              ${COMPOSE_TAB === 'reply' ? `<div class="template-favourites" id="template-favourites-${window.escAttr(id)}" aria-label="Favourite response templates">${favouritesRow(id)}</div>` : ''}
              ${COMPOSE_TAB === 'reply' ? renderReplyRecipients(t) : ''}
              ${COMPOSE_TAB === 'reply'
                // Rich editor host. Quill mounts into it after render
                // (mountComposer below); the draft is restored as HTML there.
                ? `<div class="compose-area compose-rich" id="compose-${id}" data-rich="1" data-ticket-id="${window.escAttr(id)}"></div>`
                : `<textarea class="compose-area" id="compose-${id}" ${personalDraftEditable(id) ? '' : 'disabled'} data-ticket-id="${window.escAttr(id)}" data-input-action="td.composeInput" placeholder="Add an internal note… type @ to mention an agent">${window.escHtml(loadDraft(id))}</textarea>`}
              ${COMPOSE_TAB === 'reply' ? `<div class="pending-att" id="pending-att-${id}"></div>` : ''}
              <div id="reply-review-${id}" class="reply-review-panel" role="status" aria-live="polite">${renderReplyReview(id)}</div>
              <div class="comp-meta">
                <span id="draft-status-${id}" role="status">${window.escHtml(draftSyncStatus(id))}</span>
                <button type="button" class="btn btn-sm" id="draft-conflict-${id}" data-action="td.resolveDraft" data-ticket-id="${window.escAttr(id)}" ${draftHasConflict(id) ? '' : 'hidden'}>Review draft copies</button>
                <button type="button" class="btn btn-sm composer-save" data-action="td.saveDraftAndExit" data-ticket-id="${window.escAttr(id)}">Save draft and exit</button>
                <span id="char-count-${id}">${loadDraft(id).length} chars</span>
              </div>
            </div>
              <div class="composer-foot">
                <div class="composer-actions" role="group" aria-label="Reply tools">
                  <button class="btn btn-sm" data-permission="tickets.attach" data-action="td.showAttach" data-ticket-id="${window.escAttr(id)}">Attach${t.attachments&&t.attachments.length?' · '+t.attachments.length:''}</button>
                  <button type="button" class="btn btn-sm composer-tool" data-action="td.macroPanel" data-ticket-id="${window.escAttr(id)}" aria-label="Insert template" aria-keyshortcuts="Control+Shift+Space Meta+Shift+Space" title="Insert template (Ctrl/Cmd+Shift+Space)">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H5v18h14V8zM14 3v5h5M8 12h8M8 16h6"/></svg>
                  </button>
                  <button type="button" class="btn btn-sm composer-tool" data-action="td.macroModal" data-ticket-id="${window.escAttr(id)}" aria-label="Apply macro" title="Apply macro">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 10-13h-7z"/></svg>
                  </button>
                  ${COMPOSE_TAB === 'reply' && t._uuid ? `<button type="button" class="btn btn-sm composer-tool" data-permission="tickets.view_all" data-action="td.similarReplies" data-ticket-id="${window.escAttr(id)}" aria-label="Similar replies" title="Similar replies">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h14v11H8l-5 4zM10 17h6l5 4V10h-1"/></svg>
                  </button>${window.isAdmin() ? `<button type="button" class="btn btn-sm composer-tool" data-action="td.saveTemplate" data-ticket-id="${window.escAttr(id)}" aria-label="Save as template" title="Save as template">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H5v18h9M14 3v5h5V3zM8 12h5M18 13v8M14 17h8"/></svg>
                  </button>` : ''}` : ''}
                  <span class="composer-tool-separator" aria-hidden="true"></span>
                  <button type="button" class="btn btn-sm composer-tool" data-action="td.insertVar" data-ticket-id="${window.escAttr(id)}" data-token="{name}" aria-label="Insert customer name" title="Insert customer name">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="7" r="4"/><path d="M4 21v-3a8 8 0 0 1 16 0v3"/></svg>
                  </button>
                  <button type="button" class="btn btn-sm composer-tool" data-action="td.insertVar" data-ticket-id="${window.escAttr(id)}" data-token="{ticket}" aria-label="Insert ticket ID" title="Insert ticket ID">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3 7 21M17 3l-2 18M3 8h18M3 16h18"/></svg>
                  </button>
                  <button type="button" class="btn btn-sm composer-tool" data-action="td.insertVar" data-ticket-id="${window.escAttr(id)}" data-token="{brand}" aria-label="Insert brand" title="Insert brand">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21h18M5 21V3h14v18M9 7h1M14 7h1M9 11h1M14 11h1M10 21v-6h4v6"/></svg>
                  </button>
                  <button type="button" class="btn btn-sm composer-tool" data-action="td.insertVar" data-ticket-id="${window.escAttr(id)}" data-token="{agent}" aria-label="Insert agent name" title="Insert agent name">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14v-3a8 8 0 0 1 16 0v7a3 3 0 0 1-3 3h-4M4 11H2v7h4v-7zM20 11h2v7h-4v-7z"/><circle cx="12" cy="10" r="3"/></svg>
                  </button>
                  <div class="thinking" id="thinking-${id}"><span class="dot">·</span><span class="dot">·</span><span class="dot">·</span>&nbsp;working</div>
                </div>
                <div class="composer-send-actions">
                  ${COMPOSE_TAB==='reply' ? `
                  <div style="position:relative;display:inline-block">
                    <button class="btn btn-sm" data-permission="tools.ai" data-action="td.toggleAIMenu" data-ticket-id="${window.escAttr(id)}">AI ▾</button>
                    <div id="ai-menu-${id}" class="comp-menu">
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="draft">Draft reply</button>
                      ${KB_INTEGRATION.enabled ? `<button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="kb-reply" title="Draft a reply grounded in your external KB">Draft reply with KB</button>` : ''}
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="improve">Improve writing</button>
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="shorten">Shorten</button>
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="lengthen">Add detail</button>
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="friendly">Friendlier tone</button>
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="formal">More formal</button>
                      <button type="button" class="comp-menu-item" data-permission="tools.ai" data-action="td.aiAction" data-ticket-id="${window.escAttr(id)}" data-verb="translate">Translate to English</button>
                    </div>
                  </div>` : ''}
                  <div style="position:relative;display:inline-flex">
                    <button class="btn btn-sm btn-solid composer-send" data-permission="${COMPOSE_TAB === 'note' ? 'tickets.note' : 'tickets.reply'}" data-action="td.send" data-ticket-id="${window.escAttr(id)}">${COMPOSE_TAB==='reply'?'Send':'Add note'}</button>
                    <button class="btn btn-sm btn-solid composer-send-more" data-permission="${COMPOSE_TAB === 'note' ? 'tickets.note' : 'tickets.reply'}" data-action="td.toggleSendMenu" data-ticket-id="${window.escAttr(id)}" aria-label="More send options" title="More send options">▾</button>
                    <div id="send-menu-${id}" class="comp-menu">
                      ${sendActions().filter(a => COMPOSE_TAB === 'reply' || a.status !== 'closed').map(a => `<button type="button" class="comp-menu-item" aria-label="${window.escAttr(COMPOSE_TAB === 'reply' ? a.label : a.label.replace('Send', 'Add note'))}" ${COMPOSE_TAB === 'reply' ? `aria-describedby="send-action-hint-${window.escAttr(id)}-${window.escAttr(a.status || 'send')}"` : ''} data-permission="${COMPOSE_TAB === 'note' ? 'tickets.note' : 'tickets.reply'}${a.status ? ' tickets.close tickets.edit' : ''}" data-action="${a.status ? 'td.sendAnd' : 'td.send'}" data-ticket-id="${window.escAttr(id)}" data-status="${window.escAttr(a.status)}"><span>${window.escHtml(COMPOSE_TAB === 'reply' ? a.label : a.label.replace('Send', 'Add note'))}</span>${COMPOSE_TAB === 'reply' ? `<small id="send-action-hint-${window.escAttr(id)}-${window.escAttr(a.status || 'send')}" style="display:block;color:var(--ink3);white-space:normal">${window.escHtml(a.hint)}</small>` : ''}</button>`).join('')}
                      ${COMPOSE_TAB==='reply' ? `<button type="button" class="comp-menu-item" data-permission="${COMPOSE_TAB === 'note' ? 'tickets.note' : 'tickets.reply'}" data-action="td.sendWithoutAI" data-ticket-id="${window.escAttr(id)}" aria-label="Send without AI…" aria-describedby="send-without-ai-hint-${window.escAttr(id)}"><span>Send without AI…</span><small id="send-without-ai-hint-${window.escAttr(id)}" style="display:block;color:var(--ink3);white-space:normal">${window.escHtml(SEND_WITHOUT_AI_HINT)}</small></button>` : ''}
                    </div>
                  </div>
                </div>
              </div>
          </div>
        </div>
        <aside class="ticket-sidebar" id="ticket-details-${id}" aria-label="Ticket details">
          <div class="ticket-details-header"><strong>Ticket details</strong><button class="btn btn-sm" data-action="tl.closeDetails" data-ticket-id="${window.escAttr(id)}" aria-label="Close ticket details">Close</button></div>
          ${cust?`
          <div class="ts-section" id="ticket-customer" data-cust-id="${window.escAttr(cust.id)}" style="cursor:pointer" data-action="td.openCustomer">${renderTicketCustomer(cust)}</div>`:``}
          <div class="ts-section">
            <div class="ts-heading">Properties</div>
            ${renderTicketCategory(t)}
            <label class="ticket-assignee-label" for="ticket-agent-${window.escAttr(id)}">Assigned to</label>
            <select class="ts-select" id="ticket-agent-${window.escAttr(id)}" aria-label="Assigned agent" data-permission="${can('tickets.assign') ? 'tickets.assign' : 'tickets.assign_self'}" data-change-action="td.setAgent" data-ticket-id="${window.escAttr(id)}">
              ${AGENTS.filter(a => can('tickets.assign') || a.userId === SESSION?.userId || a.name === t.agent).map(a=>`<option value="${window.escAttr(a.name)}" ${t.agent===a.name?'selected':''}>${window.escHtml(a.name)}${isAgentOOO(a.name) ? ' (OOO)' : ''}</option>`).join('')}
            </select>
          </div>
          ${unscoredCount > 0 ? `<details class="ts-section ticket-secondary"><summary>Sentiment · ${unscoredCount} unscored</summary>${sentimentBackfillBar}</details>` : ''}
          <details class="ts-section ticket-secondary"><summary>Suggested tags</summary><div id="ticket-tag-suggestions-${window.escAttr(id)}"></div></details>
          ${closureDetails(t)}
          <details class="ts-section ticket-secondary"><summary>Customer satisfaction</summary>
          <div class="ts-section">
            <div class="ts-heading">CSAT</div>
            <div class="csat-ring-wrap">
              <div class="csat-ring">
                <svg width="44" height="44" viewBox="0 0 44 44"><circle cx="22" cy="22" r="18" fill="none" stroke="var(--rule)" stroke-width="4"/><circle cx="22" cy="22" r="18" fill="none" stroke="${csatColor}" stroke-width="4" stroke-dasharray="${dash} ${circumference-dash}" stroke-linecap="round"/></svg>
                <div class="csat-inner" style="color:${csatColor};font-size:10px">${csatScore>0?csatScore.toFixed(1):'—'}</div>
              </div>
              <div style="font-size:11px;color:var(--ink2)">Avg score<br/><span style="color:var(--ink3);font-family:'Inter',sans-serif;font-size:11px">${TICKETS.filter(x=>x.customerId===t.customerId&&x.csat).length} rated tickets</span></div>
            </div>
          </div>
          ${ticketCSATBlock(t)}
          </details>
          ${aiSummaryBlock}
          <details class="ts-section ticket-secondary"><summary>SLA & timing</summary>
          <span style="font-family:'Inter',sans-serif;font-size:11px;color:var(--ink3);margin-left:auto">SLA: <span class="${t.status !== 'closed' && findMatchingSLAPolicy(t) ? `sla-${t.sla}` : ''}">${t.status === 'closed' ? 'N/A' : !findMatchingSLAPolicy(t) ? 'No matching policy' : t.sla.toUpperCase()}</span></span>
          ${timeBlock}
          ${slaBlock}
          </details>
          ${followersBlock}
          ${kbBlock}
          ${extKbBlock}
          ${timeLogBlock}
          ${t.status==='gdpr'||t.category==='GDPR'?`
          <div class="ts-section">
            <div class="ts-heading">GDPR Actions</div>
            <button class="btn btn-sm btn-danger" style="width:100%;margin-bottom:5px;justify-content:center" data-permission="data.erase" data-action="td.gdprErasure">Erase customer data</button>
            <button class="btn btn-sm" style="width:100%;justify-content:center" data-permission="data.export" data-action="td.gdprExport">Export for review</button>
          </div>`:''}
          ${mergedFromBlock}
          ${linkedBlock}
          ${otherTickets.length?`
          <div class="ts-section">
            <div class="ts-heading">Other tickets (${otherTickets.length})</div>
            ${otherTickets.map(ot=>{ const url = ticketUrl(ot.id); return `
              <div class="other-ticket">
                <div class="other-ticket-id"><span>${window.escHtml(ot.id)}</span>${copyButton(ot.id, `ticket ID ${ot.id}`)}${url ? `<a class="other-ticket-link" href="${window.escAttr(url)}" data-action="copy.value" data-copy-value="${window.escAttr(url)}" aria-label="${window.escAttr(`Copy link to ticket ${ot.id}`)}">Copy link</a>` : ''}</div>
                <button type="button" class="other-ticket-open" data-action="td.openTicket" data-ticket-id="${window.escAttr(ot.id)}" aria-label="${window.escAttr(`Open ticket ${ot.id}: ${ot.subject}`)}">
                <span class="other-ticket-subj">${window.escHtml(ot.subject)}</span>
                <span class="other-ticket-meta">Created: ${window.escHtml(ticketCreatedLabel(ot))}</span>
                <span class="tag tag-${ot.status}">${window.escHtml(ot.status)}</span>
                </button>
              </div>`; }).join('')}
          </div>`:''}
          ${activityBlock}
          ${(window.canDeleteRecords() || isTicketBlank(t)) ? `
          <div class="ts-section">
            <div class="ts-heading">Danger zone</div>
            <button class="btn btn-sm btn-danger" style="width:100%;justify-content:center" data-action="td.deleteTicket" data-ticket-id="${window.escAttr(id)}">Delete ticket</button>
            ${!can('tickets.delete') ? `<div style="font-size:10.5px;color:var(--ink3);margin-top:6px;line-height:1.4">Deletable because this ticket has no messages or notes yet.</div>` : ''}
          </div>` : ''}
        </aside>
      </div>
    </div>`;
  mountLanguageAvailability(document.getElementById(`customer-language-select-${id}`), document.getElementById(`translation-availability-${id}`));
  applyPermissionControls(main);
  syncTicketLayout(id);
  syncRoute('tickets', id);
  if (cust) {
    void refreshCustomerAccount(cust, () => { refreshTicketCustomer(cust); void ensureCustomerLanguage(t); }, (err) => {
      if (CURRENT_TICKET === id && document.getElementById('ticket-customer')?.dataset.custId === cust.id) {
        showToast(err?.message || "Couldn't refresh account details.", 'error');
      }
    });
  }
  if (entering) {
    Promise.all(['reply','note'].map(tab => refreshPersonalDraft(id, tab))).then(() => {
      if (CURRENT_TICKET === id) openTicket(id);
    });
  }

  // Fresh opens start at the newest message; refreshes retain the reader's place.
  const thread = document.getElementById('thread-' + id);
  if (thread) {
    restoreMessageScroll(thread, keepScroll);
    sizeMessageFrames(thread, keepScroll);
  }

  mountTagControls(t, () => JSON.stringify({ subject: t.subject, conversation: (t.msgs || []).map(m => ({ role: m.role, text: m.text || m.body })), draft: COMPOSE_TAB === 'reply' ? getPlainText(id) : '' }), tag => addTicketTag(id, tag), tag => removeTicketTag(id, tag));

  // Mount the rich editor for the reply tab and repaint the pending-upload
  // chips. Fire-and-forget: the composer falls back to plain text if the
  // editor can't load, and neither may break the render.
  if (COMPOSE_TAB === 'reply') {
    mountComposer(id, {
      initialHtml: loadDraft(id),
      readOnly: !personalDraftEditable(id),
      placeholder: conversationNotStarted(t) ? 'Write a message or use AI…' : 'Write a reply or use AI…',
      onChange: () => onComposeInput(id),
    }).then(() => syncTicketLayout(id)).catch((err) => console.warn('[composer] mount failed:'));
    renderPendingAttachments(id);
  }
  if (['td.originalConversation', 'td.translatedConversation'].includes(focusedLanguageAction)) {
    document.querySelector(`[data-action="${focusedLanguageAction}"]`)?.focus({ preventScroll: true });
  }
  ensureConversationTranslation(t);
  mountAttachmentThumbnails(document.getElementById('ticket-page-'+id),t._uuid);
  void ensureCustomerLanguage(t);
}

function setComposeTab(tab, id) {
  const mode = captureTicketLayout(id).mode === 'expanded' ? 'expanded' : 'edit';
  if (COMPOSE_TAB === tab) { setComposerMode(id, mode, true); return; }
  setComposeTabValue(tab);
  openTicket(id);
  setComposerMode(id, mode, true);
}

// A ticket is BLANK when it holds no real messages — nothing from the
// customer, no sent agent/ai reply, no internal note; 'system' rows are
// merge/audit bookkeeping. Anyone may delete a blank ticket (one started in
// error — an unsent compose draft lives only in localStorage, so it can't
// make a ticket non-blank). For API tickets the thread must actually be
// loaded before we trust msgs (list rows carry msgs:[] until then); the
// server re-verifies with the same rule regardless.
function isTicketBlank(t) {
  if (t._uuid && !t._detailLoaded) return false;
  // KEEP IN SYNC with the server rule in api/src/routes/tickets.ts
  // DELETE /:id — blank ⇔ no message whose role is one of these four.
  const REAL_ROLES = ['customer', 'agent', 'ai', 'note'];
  return (t.msgs || []).every(m => !REAL_ROLES.includes(m.r));
}

function deleteTicketPrompt(id) {
  const t = TICKETS.find(x => x.id === id);
  if (!t) return;
  const blank = isTicketBlank(t);
  if (!window.canDeleteRecords() && !blank) return;
  showDangerConfirm({
    title: `Delete ${id}`,
    bodyHtml: `<div style="font-size:13px;color:var(--ink2);line-height:1.6">Permanently delete <strong style="color:var(--ink)">${window.escHtml(id)} · ${window.escHtml(t.subject || '')}</strong>${blank ? '' : ' and its full conversation history'}? This cannot be undone.</div>`,
    confirmLabel: 'Delete ticket',
    onConfirm: async () => {
      // Close before the await — a modal left open during the round-trip
      // fires a second DELETE on a double-click (spurious 404 alert).
      closeModal();
      if (t._uuid) {
        try { await apiDelete(`/api/v1/tickets/${t._uuid}`); }
        catch (err) { showToast(`Couldn't delete: ${err?.message || err}`, 'error', 6000); return; }
      }
      clearAllDrafts(id);
      const i = TICKETS.findIndex(x => x.id === id);
      if (i >= 0) TICKETS.splice(i, 1);
      // Drop it from any bulk selection too, or the list's bulk bar keeps
      // counting a ghost row.
      TICKET_SELECTED_IDS.delete(id);
      setCurrentTicket(null);
      updateNavBadges();
      renderPage('tickets');
    },
  });
}

function getTicketTimes(t) {
  const msgs = t.msgs || [];
  const customerMsgs = msgs.filter(m => m.r === 'customer');
  const agentMsgs = msgs.filter(m => m.r === 'agent' || m.r === 'ai');

  let firstResp = '—';
  if (customerMsgs.length && agentMsgs.length) {
    const cust = customerMsgs[0];
    const agentAfter = agentMsgs.find(a => msgs.indexOf(a) > msgs.indexOf(cust));
    if (agentAfter && /^\d+:\d+/.test(cust.ts) && /^\d+:\d+/.test(agentAfter.ts)) {
      const [ch, cm] = cust.ts.split(':').map(Number);
      const [ah, am] = agentAfter.ts.split(':').map(Number);
      const diff = Math.max(0, (ah - ch) * 60 + (am - cm));
      firstResp = diff === 0 ? '< 1m' : diff < 60 ? `${diff}m` : `${Math.floor(diff/60)}h ${diff%60}m`;
    }
  }

  let age = '—';
  if (t.created) {
    const created = new Date(t.created);
    // Demo personas load tickets from data.js with `created: '2025-04-16'`
    // across the board, so a frozen "today" keeps demo ages looking fresh.
    // Real tickets carry `_uuid` and need the actual current date.
    const today = t._uuid ? new Date() : new Date('2025-04-16');
    const days = Math.max(0, Math.floor((today - created) / 86400000));
    age = days === 0 ? 'today' : days === 1 ? '1 day' : `${days} days`;
  }

  return { firstResp, age, created: t.created || '—', lastUpdate: t.updated || '—' };
}

function getSuggestedKB(t) {
  const tokens = (t.subject || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3);
  const cat = (t.category || '').toLowerCase();
  const scored = KB_ARTICLES.map(a => {
    let score = 0;
    if (a.category.toLowerCase() === cat) score += 3;
    const text = (a.title + ' ' + a.body).toLowerCase();
    tokens.forEach(tok => { if (text.includes(tok)) score += 1; });
    return { a, score };
  }).filter(s => s.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
  return scored.map(s => s.a);
}

function toggleWatch(id) {
  const t = TICKETS.find(x => x.id === id);
  if (!t || !SESSION) return;
  if (!t.followers) t.followers = [];
  const idx = t.followers.indexOf(SESSION.name);
  if (idx >= 0) t.followers.splice(idx, 1);
  else t.followers.push(SESSION.name);
  openTicket(id);
}

globalThis.window?.addEventListener?.('respovia:template-favourites', () => {
  const row = document.getElementById('template-favourites-' + CURRENT_TICKET);
  if (!row) return;
  const focusedKey = row.contains(document.activeElement) ? document.activeElement.dataset.templateKey : null;
  const scrollLeft = row.querySelector('.template-favourites-links')?.scrollLeft || 0;
  row.innerHTML = favouritesRow(CURRENT_TICKET);
  row.querySelector('.template-favourites-links').scrollLeft = scrollLeft;
  if (focusedKey) {
    const next = [...row.querySelectorAll('button')].find(button => button.dataset.templateKey === focusedKey);
    (next || document.querySelector('[data-action="td.macroPanel"]'))?.focus();
  }
});

export async function insertMacro(ticketId, idx) {
  const r = CANNED_RESPONSES[idx];
  if (!r) return;
  const t = TICKETS.find(x => x.id === ticketId);
  closeModal();
  if (t && await appendTemplate(t, r)) onComposeInput(ticketId);
}

export async function changeTicketStatus(id, val, reasonKey, { silent = false } = {}) {
  const t = TICKETS.find(x => x.id === id);
  if (!t) return false;
  if (selectedStatus(t) === val) return true;
  const workspace = getWorkspaceId(), jwt = getJwt();
  await loadStatusOptions();
  if (workspace !== getWorkspaceId() || jwt !== getJwt() || !TICKETS.includes(t)) return false;
  const choice = statusChoice(val);
  if (val !== 'spam' && (!choice || !choice.is_active)) { showToast('This status is unavailable. Refresh the status options.'); return false; }
  const category = choice?.base_key || 'closed';
  if (category === 'closed' || val === 'spam') {
    const select = document.querySelector('[aria-label="Ticket status"]');
    if (select) select.value = selectedStatus(t);
    await (val === 'spam' ? markTicketsSpam : showCloseTickets)([id], async (succeeded) => {
      if (!succeeded.length) return false;
      updateNavBadges();
      if (t._uuid) await loadTicketDetail(id);
      if (CURRENT_TICKET === id) openTicket(id);
    }, val === 'spam' ? 'spam' : '', val === 'spam' ? 'closed' : val);
    return false;
  }
  if (t.status === 'closed' && category !== 'open') { showToast('Reopen the ticket before changing its status.'); openTicket(id); return false; }
  if (reasonKey === undefined) {
    const select = document.querySelector('[aria-label="Ticket status"]');
    if (select) select.value = selectedStatus(t);
    reasonKey = await chooseStatusReason(choice);
    if (reasonKey === undefined) return false;
  }
  if (workspace !== getWorkspaceId() || jwt !== getJwt() || !TICKETS.includes(t)) return false;
  // Demo state is local; live survey timestamps belong to the mailer.
  const stampCsat = !t._uuid && category === 'resolved' && choice.send_survey && !t.csatRequestedAt && !t.csat
    ? new Date().toISOString().slice(0, 10)
    : null;
  if (t._uuid) {
    try {
      const res = await apiPatch(`/api/v1/tickets/${t._uuid}`, { status_option_key: val, status_reason: reasonKey });
      if (workspace !== getWorkspaceId() || jwt !== getJwt() || !TICKETS.includes(t)) return false;
      applySavedActivity(t, res);
      t.statusOption = res.ticket.status_option_key;
      t.statusSurveyEnabled = res.ticket.status_survey_enabled;
      t.csatRequestedAt = res.ticket?.csat_requested_at?.slice(0, 10) || null;
      if (res.survey) notifySurveyResult(res.survey);
    }
    catch (err) { if (CURRENT_TICKET === id) { const el = document.querySelector('[aria-label="Ticket status"]'); if (el) el.value = selectedStatus(t); } if (!silent) alert(`Couldn't change status: ${err?.message || err}`); return false; }
  }
  if (!t._uuid) logTicketEvent(id, 'status', `Status: ${t.status} → ${val}${reasonKey ? ' · Reason: ' + choice.reasons.find(r => r.key === reasonKey)?.label : ''}`);
  t.status = category;
  t.statusOption = val;
  if (!t._uuid) t.statusSurveyEnabled = choice.send_survey;
  invalidateAgentReport();
  t.closureReason = null; t.closureNote = null; t.closedAt = null; t.closedByUserId = null;
  refreshTicketSLA(t);
  if (stampCsat) {
    t.csatRequestedAt = stampCsat;
    logTicketEvent(id, 'system', 'CSAT survey sent to customer');
  }
  updateNavBadges();
  if (CURRENT_TICKET === id) openTicket(id);
  return true;
}
function quickStatus(id, val) { return changeTicketStatus(id, val); }

// Trigger server-side sentiment backfill for a ticket. Sequential
// scoring means a slow ticket (lots of unscored messages) will take
// a few seconds — show a "Scoring…" label and reload from the API
// when done so the in-thread badges + the auto-priority bump (if it
// fires) reflect the new state. Demo personas without _uuid are
// already filtered out at the render site, so this assumes _uuid.
async function backfillTicketSentiment(id) {
  const t = TICKETS.find(x => x.id === id);
  if (!t?._uuid) return;
  try {
    const res = await apiPost(`/api/v1/tickets/${t._uuid}/sentiment/backfill`);
    // Force a re-fetch of the ticket detail so the score badges +
    // potentially-bumped priority + system audit message all land.
    await loadTicketDetail(id);
    openTicket(id);
    if (res.total && res.scored < res.total) {
      alert(`Scored ${res.scored} of ${res.total} messages — the rest were skipped (likely AI budget exhausted).`);
    }
  } catch (err) {
    alert(`Backfill failed: ${err?.message || err}`);
  }
}
export async function addTicketTag(id, raw) {
  const jwt = getJwt(), workspace = getWorkspaceId();
  const tag = String(raw || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  if (!tag) return;
  if (!TAG_LIBRARY.some(t => t.tag === tag)) { alert('Choose an existing tag. Admins can create tags in Settings.'); return; }
  const t = TICKETS.find(x => x.id === id); if (!t) return;
  if (!t.tags) t.tags = [];
  if (t.tags.includes(tag)) { openTicket(id); return; }
  if (t._uuid) {
    try {
      const saved = await apiPost(`/api/v1/tickets/${t._uuid}/tags`, { tag });
      if (jwt !== getJwt() || workspace !== getWorkspaceId()) return;
      applySavedActivity(t, saved);
    }
    catch (err) { alert(`Couldn't add tag: ${err?.message || err}`); return; }
  }
  t.tags.push(tag);
  if (!t._uuid) logTicketEvent(id, 'tag', `Tagged: ${tag}`);
  const lib = TAG_LIBRARY.find(x => x.tag === tag);
  if (lib) lib.count++;
  if (CURRENT_TICKET === id) openTicket(id);
}
async function removeTicketTag(id, tag) {
  const jwt = getJwt(), workspace = getWorkspaceId();
  const t = TICKETS.find(x => x.id === id); if (!t) return;
  if (!(t.tags || []).includes(tag)) { openTicket(id); return; }
  if (t._uuid) {
    try { await apiDelete(`/api/v1/tickets/${t._uuid}/tags/${encodeURIComponent(tag)}`); }
    catch (err) { alert(`Couldn't remove tag: ${err?.message || err}`); return; }
  }
  if (jwt !== getJwt() || workspace !== getWorkspaceId()) return;
  if (!t._uuid) logTicketEvent(id, 'tag', `Tag removed: ${tag}`);
  if (t._uuid) t._detailLoaded = false;
  t.tags = (t.tags || []).filter(x => x !== tag);
  const lib = TAG_LIBRARY.find(x => x.tag === tag);
  if (lib && lib.count > 0) lib.count--;
  if (CURRENT_TICKET === id) openTicket(id);
}
export async function changeTicketPriority(id, val) {
  const t = TICKETS.find(x => x.id === id);
  if (!t || t.priority === val) return;
  if (t._uuid) {
    try { applySavedActivity(t, await apiPatch(`/api/v1/tickets/${t._uuid}`, { priority_key: val })); }
    catch (err) { if (CURRENT_TICKET === id) { const el = document.querySelector('[aria-label="Ticket priority"]'); if (el) el.value = t.priority; } alert(`Couldn't change priority: ${err?.message || err}`); return; }
  }
  if (!t._uuid) logTicketEvent(id, 'priority', `Priority: ${t.priority} → ${val}`);
  t.priority = val;
  refreshTicketSLA(t);
  if (CURRENT_TICKET === id) openTicket(id);
}
export async function changeTicketAgent(id, val) {
  const t = TICKETS.find(x => x.id === id);
  if (!t) return;
  const old = t.agent || 'Unassigned';
  if (old === val) return;
  if (t._uuid) {
    // val is the agent name (matches AGENTS[i].name). Resolve to a user_id
    // for the API; empty/Unassigned → null to clear assignment.
    const assignee = val && val !== 'Unassigned' ? AGENTS.find(a => a.name === val) : null;
    const assignedUserId = assignee?.userId ?? null;
    try { applySavedActivity(t, await apiPatch(`/api/v1/tickets/${t._uuid}`, { assigned_user_id: assignedUserId })); }
    catch (err) { alert(`Couldn't reassign: ${err?.message || err}`); return; }
    t.assignedUserId = assignedUserId;
  }
  if (!t._uuid) logTicketEvent(id, 'agent', `Reassigned: ${old} → ${val}`);
  t.agent = val;
  if (CURRENT_TICKET === id) openTicket(id);
}

function prevNextTicket(dir) {
  const idx = TICKETS.findIndex(t => t.id === CURRENT_TICKET);
  const next = TICKETS[idx + dir];
  if (next) openTicket(next.id);
}


function editTicketSubject(id) {
  const ticket = TICKETS.find(t => t.id === id);
  if (!ticket) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  let saving = false;
  showModal('Edit subject', `<label class="form-label" for="edit-ticket-subject">Subject</label>
    <input class="form-input" id="edit-ticket-subject" value="${window.escAttr(ticket.subject)}" required maxlength="500">
    <p id="edit-subject-error" role="alert"></p>`, async () => {
    const input = document.getElementById('edit-ticket-subject');
    if (saving || !input || workspace !== getWorkspaceId() || jwt !== getJwt() || !TICKETS.includes(ticket)) return;
    input.value = input.value.trim();
    if (!input.reportValidity()) return;
    saving = true;
    try {
      const result = ticket._uuid
        ? await apiPatch(`/api/v1/tickets/${ticket._uuid}`, { subject: input.value })
        : { ticket: { subject: input.value } };
      if (workspace !== getWorkspaceId() || jwt !== getJwt() || !TICKETS.includes(ticket)) return;
      ticket.subject = result.ticket.subject;
      if (CURRENT_TICKET === id) {
        const heading = document.getElementById('ticket-subject-' + id);
        if (heading) heading.textContent = ticket.subject;
      }
      if (input === document.getElementById('edit-ticket-subject')) closeModal();
      ensureConversationTranslation(ticket);
      showToast('Subject saved', 'success');
    } catch (error) {
      if (input === document.getElementById('edit-ticket-subject')) {
        document.getElementById('edit-subject-error').textContent = error?.message || 'Could not save the subject. Try again.';
      }
    } finally { saving = false; }
  });
  document.getElementById('edit-ticket-subject')?.focus();
}

async function saveDraftAndExit(id) {
  if (attachmentsUploading(id)) { showToast('Files are still uploading. Wait before saving and exiting.', 'warn'); return; }
  const editor = document.getElementById('compose-' + id);
  if (!editor || (editor.dataset.rich === '1' && !editor.querySelector('.ql-editor'))) {
    showToast('The editor is still loading. Try again in a moment.', 'warn');
    return;
  }
  const workspace = getWorkspaceId(), jwt = getJwt();
  try {
    onComposeInput(id);
    await Promise.all(['reply','note'].map(tab => flushPersonalDraft(id, tab)));
  } catch { showToast('Your draft has not synced. Keep this ticket open and check the draft status.', 'error'); return; }
  if (workspace === getWorkspaceId() && jwt === getJwt() && CURRENT_TICKET === id) renderPage('tickets');
}

function showDraftConflict(id) {
  const tab = COMPOSE_TAB, remote = conflictingDraft(id, tab);
  if (!remote) return;
  const text = value => window.escHtml(tab === 'reply' ? new DOMParser().parseFromString(value, 'text/html').body.textContent : value);
  const recipients = value => value ? `<p>To: ${window.escHtml(value.to.join(', '))}<br>CC: ${window.escHtml(value.cc || 'None')}<br>From: ${window.escHtml(value.sending_address || 'Workspace default')}</p>` : '';
  const files = value => `<p>Files: ${window.escHtml((value||[]).map(a=>a.filename).join(', ')||'None')}</p>`;
  const workspace = getWorkspaceId(), jwt = getJwt();
  showModal('Choose a draft', `<p>This ticket has different drafts on two devices. Compare both copies before choosing.</p>
    <label class="form-label" for="draft-copy-local">This device</label><textarea id="draft-copy-local" class="form-input" readonly>${text(loadDraft(id,tab))}</textarea>
    ${recipients(draftSnapshot(id,tab).recipients)}
    ${files(draftSnapshot(id,tab).attachments)}
    <label class="form-label" for="draft-copy-remote">Synced copy</label><textarea id="draft-copy-remote" class="form-input" readonly>${text(remote.body)}</textarea>
    ${remote.body || remote.attachments?.length ? '' : '<p>The synced copy is empty. It may have been sent or cleared on another device.</p>'}
    ${recipients(remote.recipients)}
    ${files(remote.attachments)}
    <button type="button" class="btn" data-action="td.useSyncedDraft" data-ticket-id="${window.escAttr(id)}" data-tab="${tab}" data-workspace="${window.escAttr(workspace)}" data-user="${window.escAttr(SESSION.userId)}">Use synced copy</button>`, async () => {
      if (workspace !== getWorkspaceId() || jwt !== getJwt()) return;
      try { await resolvePersonalDraft(id, tab, true); closeModal(); }
      catch (error) { showToast(error.message, 'error'); }
    }, 'Keep this device’s copy');
}

function editTicketNote(ds) {
  if (!window.isAdmin()) return;
  const t = TICKETS.find(x => x.id === ds.ticketId);
  if (!t || t.mergedInto) return;
  const m = ds.noteId ? t.msgs.find(x => x._uuid === ds.noteId) : !t._uuid ? t.msgs[Number(ds.msgIdx)] : null;
  if (!m || m.r !== 'note') return;
  const original = m.t;
  const body = document.getElementById(`ticket-note-${t.id}-${ds.msgIdx}`);
  showNoteEditor({ text: original, maxLength: 100000,
    save: async text => t._uuid
      ? (await apiPatch(`/api/v1/tickets/${t._uuid}/messages/${m._uuid}`, { text, original_text: original })).note.body
      : text,
    onSaved: text => {
      if (!t._uuid) recordDemoNoteRevision(m, original, text, m.html);
      m.t = text; m.html = null;
      delete m.tOriginal; delete m.translatedTo;
      if (body?.isConnected) body.innerHTML = renderTextWithMentions(text);
    },
  });
}

export function onComposeInput(id) {
  const el = document.getElementById('compose-' + id);
  if (!el) return;
  // The draft holds HTML for the rich reply box and plain text for a note, so
  // a restored draft keeps its formatting.
  const draft = getHtml(id) ?? getPlainText(id);
  const text = getPlainText(id);
  saveDraft(id, draft);
  const ticket=TICKETS.find(t=>t.id===id);
  if (COMPOSE_TAB === 'reply' && ticket) scheduleTagSuggestions(ticket);
  if(COMPOSE_TAB==='reply' && ticket?.replyRecipients) saveDraftRecipients(id, replyDraft(ticket));
  if(COMPOSE_TAB==='reply')queueSharedAiDraftSave(id,ticket?._uuid,text,getHtml(id));
  const launcher = document.querySelector?.(`#ticket-page-${id} [data-compose-launch][data-tab="${COMPOSE_TAB}"]`);
  if (launcher) launcher.textContent = (COMPOSE_TAB === 'reply' ? (ticket ? replyLabel(ticket) : 'Reply') : 'Internal note') + (draft ? ' · draft' : '');
  const cc = document.getElementById('char-count-' + id);
  if (cc) cc.textContent = `${text.length} chars`;
  const ds = document.getElementById('draft-status-' + id);
  if (ds) ds.textContent = draftSyncStatus(id);
  if (COMPOSE_TAB === 'note') updateMentionDropdown(id, el);
  else hideMentionDropdown();
  // Broadcast composing presence: empty box = not composing, anything
  // else = composing. Only meaningful for the reply tab — internal
  // notes aren't outbound, so we don't surface "Emma is typing" for
  // notes (avoids false-alarming the send-confirm flow).
  setComposing(COMPOSE_TAB === 'reply' && !isComposerEmpty(id));
}


function insertVar(id, token) {
  const t = TICKETS.find(x => x.id === id);
  const cust = t ? CUSTOMERS.find(c => c.id === t.customerId) : null;
  let val = token;
  if (token === '{name}'   && cust) val = cust.first;
  else if (token === '{ticket}')    val = id;
  else if (token === '{brand}' && cust) val = cust.brand;
  else if (token === '{agent}' && t) val = t.agent || '';
  insertAtCursor(id, val);
  onComposeInput(id);
}

function toggleAIMenu(id) {
  const m = document.getElementById('ai-menu-' + id);
  if (!m) return;
  document.getElementById('send-menu-' + id)?.style.setProperty('display', 'none');
  m.style.display = m.style.display === 'block' ? 'none' : 'block';
}
function hideAIMenu(id)  { const m = document.getElementById('ai-menu-'   + id); if (m) m.style.display = 'none'; }
function toggleSendMenu(id) {
  const m = document.getElementById('send-menu-' + id);
  if (!m) return;
  document.getElementById('ai-menu-' + id)?.style.setProperty('display', 'none');
  m.style.display = m.style.display === 'block' ? 'none' : 'block';
}
function hideSendMenu(id) { const m = document.getElementById('send-menu-' + id); if (m) m.style.display = 'none'; }

async function sendComposeAnd(id, status) {
  hideSendMenu(id);
  const composeTab = COMPOSE_TAB;
  if (CURRENT_TICKET !== id) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  await loadStatusOptions(true);
  if (workspace !== getWorkspaceId() || jwt !== getJwt() || CURRENT_TICKET !== id || COMPOSE_TAB !== composeTab) return;
  if (!statusOptionsState().ready || !statusChoice(status)?.is_active) { showToast('This status is unavailable. Refresh the status options before sending.'); return; }
  if (status === 'closed') {
    if (COMPOSE_TAB !== 'reply') return;
    showCloseTickets([id], async succeeded => {
      if (!succeeded.length) return;
      updateNavBadges();
      const ticket = TICKETS.find(t => t.id === id);
      if (ticket?._uuid) await loadTicketDetail(id);
      if (CURRENT_TICKET === id) openTicket(id);
    }, '', 'closed', () => COMPOSE_TAB === 'reply' && CURRENT_TICKET === id
      ? sendCompose(id, false, { requireEmail: true }) : false);
    return;
  }
  const reason = await chooseStatusReason(statusChoice(status));
  if (reason === undefined || workspace !== getWorkspaceId() || jwt !== getJwt() || CURRENT_TICKET !== id || COMPOSE_TAB !== composeTab) return;
  const serverAction = composeTab === 'reply' && TICKETS.find(t => t.id === id)?._uuid;
  const sent = await sendCompose(id, false, { requireEmail: composeTab === 'reply',
    ...(serverAction ? { afterSend: { status, reason } } : {}) });
  if (serverAction) return;
  if (sent === false || workspace !== getWorkspaceId() || jwt !== getJwt() || CURRENT_TICKET !== id || COMPOSE_TAB !== composeTab) return;
  if (COMPOSE_TAB === 'reply') await applySentStatus(id, status, reason);
  else await changeTicketStatus(id, status, reason);
  if (CURRENT_TICKET === id) openTicket(id);
}

// Retry only the status update after confirmed sending; never consume another draft.
async function applySentStatus(id, status, reason) {
  const workspace = getWorkspaceId(), jwt = getJwt();
  const current = () => workspace === getWorkspaceId() && jwt === getJwt() && CURRENT_TICKET === id;
  let busy = false;
  const update = async () => {
    if (!current()) return false;
    try { return await changeTicketStatus(id, status, reason, { silent: true }); }
    catch { return false; }
  };
  if (await update() !== false || !current()) return;
  showModal('Message sent. Status not updated.', '<p>Your message was sent. Retry the status update only; this will not send another message.</p><p id="sent-status-error" role="alert"></p>', async () => {
    if (busy || !current()) return;
    busy = true;
    const button = document.querySelector('#modal-container [data-action="modal.confirm"]');
    if (button) button.disabled = true;
    const saved = await update();
    busy = false;
    if (!current() || button?.isConnected === false) return;
    if (saved !== false) { closeModal(); return; }
    if (button?.isConnected) button.disabled = false;
    const error = document.getElementById('sent-status-error');
    if (error) error.textContent = 'The status could not be updated. Try again or update it from the ticket.';
  }, 'Retry status only');
  const modal = document.getElementById('sent-status-error')?.closest?.('.modal');
  if (!modal) return;
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Message sent. Status not updated.');
  modal.querySelector('.modal-close').outerHTML = '<button type="button" class="modal-close" data-action="modal.close" aria-label="Close dialog" style="border:0;background:transparent;min-width:44px;min-height:44px">×</button>';
  modal.querySelectorAll('button').forEach(button => { button.style.minHeight = '44px'; });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeModal(); }
    if (event.key !== 'Tab') return;
    const buttons = [...modal.querySelectorAll('button:not(:disabled)')], first = buttons[0], last = buttons.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  modal.querySelector('[data-action="modal.confirm"]').focus();
}

function showSentTextModal(ticketId, msgIdx) {
  const t = TICKETS.find(x => x.id === ticketId);
  const m = t && t.msgs && t.msgs[msgIdx];
  if (!m) return;
  showModal(`Sent to customer · ${m.translatedTo || 'translated'}`,
    `<div style="font-size:13px;color:var(--ink);line-height:1.6;white-space:pre-wrap;word-wrap:break-word">${window.escHtml(m.t || '')}</div>`,
    null, null);
}

async function sendCompose(id, withoutAI = false, { requireEmail = false, afterSend } = {}) {
  if (sendingReplies.has(id)) return false;
  sendingReplies.add(id);
  try {
    const result = await sendComposeOnce(id, withoutAI, requireEmail, afterSend);
    if (result !== false) invalidateAgentReport();
    return result;
  }
  finally { sendingReplies.delete(id); }
}
const sendingReplies = new Set();

async function sendComposeOnce(id, withoutAI = false, requireEmail = false, afterSend) {
  const el = document.getElementById(`compose-${id}`);
  if (!el) return false;
  const txt = getPlainText(id).trim();
  if (COMPOSE_TAB === 'reply' && /\{[a-z][a-z0-9_]*\}/i.test(txt)) {
    showToast('Fill in the template placeholders before sending.', 'error');
    return false;
  }
  // A reply may be an image with no words at all, so "empty" is the editor's
  // own judgement, not just the text.
  if (isComposerEmpty(id)) return false;
  const t = TICKETS.find(x => x.id === id);
  if (!t) return false;
  const scope = getWorkspaceId(), jwt = getJwt(), tab = COMPOSE_TAB;
  if (attachmentsUploading(id)) { showToast('Files are still uploading. Wait before sending.', 'warn'); return false; }
  const attachmentIds = tab === 'reply' ? [...pendingAttachmentIds(id)] : [];
  if (tab === 'reply' && t._uuid && !t.replyRecipients) {
    showToast('Email details are still loading. Try again in a moment.', 'error');
    return false;
  }
  const recipients = tab === 'reply' ? replyRecipientPayload(t) : undefined;
  if (recipients && !recipients.to.length) {
    showToast('No email was sent because this ticket has no usable To address. Your draft has been kept. Check the customer email and workspace email settings.', 'error', 8000);
    return false;
  }
  const ccInput = document.getElementById(`reply-cc-${id}`);
  if (tab === 'reply' && ccInput && !ccInput.reportValidity()) return false;
  const draftHtml = getHtml(id);
  const customerText = latestCustomerText(t).text;
  const subjectBeforePreview = t.subject;
  const stillCurrent = () => scope === getWorkspaceId() && jwt === getJwt() && CURRENT_TICKET === id
    && !attachmentsUploading(id) && JSON.stringify(attachmentIds) === JSON.stringify(tab === 'reply' ? pendingAttachmentIds(id) : [])
    && tab === COMPOSE_TAB && getPlainText(id).trim() === txt && getHtml(id) === draftHtml
    && customerText === latestCustomerText(t).text
    && t.subject === subjectBeforePreview
    && JSON.stringify(recipients) === JSON.stringify(tab === 'reply' ? replyRecipientPayload(t) : undefined);

  // Soft double-handling guard — only for outbound replies, and only
  // for API-backed tickets where presence is actually running. Demo
  // personas never have other viewers, so the prompt is suppressed.
  if (t._uuid && COMPOSE_TAB === 'reply') {
    const ok = await confirmIfOthersComposing();
    if (!ok) return false;
  }

  let outgoing = txt;
  let original = null;
  let translatedTo = null;
  let outgoingHtml = draftHtml;
  let replyLanguage = null;
  let subjectTranslation;
  const languageChoice = JSON.stringify([t.autoTranslateReplies, t.customerLanguageManual, t.customerLanguageManual ? t.detectedCustomerLang : null]);
  if (tab !== 'note' && !withoutAI) {
    setAiThinking(true);
    try {
      // A translated reply is shown to the agent first; null = back to the draft.
      const res = await prepareAndConfirmCustomerReply(t, txt, draftHtml, { beforePreview: () => setAiThinking(false) });
      if (!res) return false;
      outgoing = res.translation;
      outgoingHtml = res.translationHtml || null;
      translatedTo = res.translatedTo;
      replyLanguage = res.replyLanguage;
      subjectTranslation = res.subjectTranslation;
      original = translatedTo ? txt : null;
    } catch (error) {
      if (error?.status === 0 && scope === getWorkspaceId() && jwt === getJwt() && CURRENT_TICKET === id) showSendConnectionError({ beforeSend: true });
      else showToast(error?.message || 'Could not translate the reply. Your draft has been kept.', 'error');
      return false;
    } finally {
      setAiThinking(false);
    }
  }
  if (!stillCurrent() || languageChoice !== JSON.stringify([t.autoTranslateReplies, t.customerLanguageManual, t.customerLanguageManual ? t.detectedCustomerLang : null])) {
    showToast('The draft or language changed. Review it before sending.', 'error');
    return false;
  }

  const isNote = COMPOSE_TAB === 'note';
  if (!isNote) {
    if (/\{[a-z][a-z0-9_]*\}/i.test(`${outgoing}\n${outgoingHtml || ''}`)) {
      showToast('Fill in the template placeholders before sending.', 'error');
      return false;
    }
    const warnings = replyWarnings({ text: outgoing, customerName: CUSTOMERS.find(c => c.id === t.customerId)?.first,
      replyLanguage, customerLanguage: t.detectedCustomerLang, review: loadMessageReview(id) });
    if (withoutAI) warnings.unshift('Send without AI: your message and subject will not be translated. The header, signature and footer will use their saved wording. Check that the customer can understand them.');
    if (warnings.length && !window.confirm(`Check before sending\n\n${warnings.join('\n\n')}\n\nSend this reply anyway?`)) return false;
    if (!stillCurrent()) return false;
  }
  const mentions = isNote ? parseMentions(outgoing) : null;
  let clearSentDraft = true;
  let emailed = !t._uuid;

  // API-backed path. The server stamps the canonical author_label + ts;
  // we use its response so the row in t.msgs matches what /tickets/:id
  // would return on a future refetch. Translation metadata (tOriginal,
  // translatedTo) is purely client-side display state — not persisted
  // server-side yet, so it lives only on the local entry.
  if (t._uuid) {
    let message, delivery, sentDraft;
    const html = isNote ? null : outgoingHtml;
    try {
      onComposeInput(id);
      sentDraft = await prepareDraftSend(id, tab);
      if (!stillCurrent()) { finishDraftSend(id, tab, sentDraft); return false; }
      const res = await apiPost(`/api/v1/tickets/${t._uuid}/messages`, {
        after_send: afterSend,
        draft_version: sentDraft.version,
        role: isNote ? 'note' : 'agent',
        email_recipients: recipients,
        body: outgoing,
        reply_language: replyLanguage || undefined,
        subject_translation: subjectTranslation,
        body_html: html || undefined,
        attachment_ids: attachmentIds.length ? attachmentIds : undefined,
        mentions: isNote ? (mentions || []).map((m) => m.userId).filter(Boolean) : undefined,
        internal_review: loadMessageReview(id),
        reply_suggestion_id: confirmedReplySuggestion(id),
      });
      message = res.message;
      delivery = res.delivery;
      emailed = delivery?.emailed === true;
      if (res.subject) t.subject = res.subject;
      try { clearSentDraft = finishDraftSend(id, tab, sentDraft, res.draft_version); }
      catch {
        clearSentDraft = false;
        showToast('Message saved. The local draft cache could not be updated. Reopen the ticket before continuing.', 'error');
      }
      if (scope !== getWorkspaceId() || jwt !== getJwt()) return true;
      applySavedActivity(t, res);
      if (afterSend && message.email_metadata?.after_send?.state !== 'applied') {
        showToast(message.email_metadata?.after_send?.state === 'pending' && !emailed
          ? 'The status will update when sending is confirmed. Do not resend while delivery is unconfirmed.'
          : 'Reply saved. The status update was not completed. Check delivery and use the ticket status control; do not send the reply again.', 'warn', 10000);
      }
    } catch (err) {
      if (sentDraft) { try { finishDraftSend(id, tab, sentDraft); } catch { /* Preserve the original send error. */ } }
      void refreshPersonalDraft(id, tab);
      if (err?.status === 0 && scope === getWorkspaceId() && jwt === getJwt() && CURRENT_TICKET === id) showSendConnectionError();
      else alert(`Couldn't send: ${err?.message || err}`);
      return false;
    }
    // Public replies are emailed to the customer; surface the outcome. Internal
    // notes have no delivery field, so this is silently skipped for them.
    if (delivery) notifyReplyDelivery(delivery);
    t.msgs.push({
      _uuid: message.id,
      createdAt: message.created_at,
      email: message.email_metadata || null,
      downloadableEmail: message.email_metadata?.status === 'sent',
      from: message.author_label,
      r: message.role,
      t: message.body,
      // Same shape GET /tickets/:id returns, so the sent reply renders exactly
      // as it will after a refetch (formatting, inline images, file chips).
      html: message.body_html || null,
      internalReview: message.internal_review || null,
      attachments: message.attachments || [],
      tOriginal: original,
      translatedTo,
      mentions,
      ts: new Date(message.created_at).toTimeString().slice(0, 5),
    });
    if (!isNote) renderPendingAttachments(id);
  } else {
    // Demo persona — no API, synthesise locally as before.
    t.msgs.push({
      from: SESSION.name,
      r: isNote ? 'note' : 'agent',
      t: outgoing,
      tOriginal: original,
      translatedTo,
      mentions,
      ts: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
    });
  }
  if (clearSentDraft) {
    if (!t._uuid) clearDraft(id, tab);
    if (CURRENT_TICKET === id && COMPOSE_TAB === tab) clearComposer(id);
  }
  if (afterSend && t._uuid) {
    try { await loadTicketDetail(id, { force: true }); }
    catch { showToast('Could not refresh the ticket. Reload to check its status and delivery.', 'warn'); }
    if (scope !== getWorkspaceId() || jwt !== getJwt()) return true;
    updateNavBadges();
  }
  if (CURRENT_TICKET === id) {
    openTicket(id);
    if (!isNote && clearSentDraft) setComposerMode(id, 'read', true);
  }
  return !requireEmail || isNote || emailed;
}

// Map the server's agent-reply delivery outcome to a transient toast. The
// reply is always saved on the ticket; this only tells the agent whether the
// customer also got it by email (and why not, when applicable).
// Exported: the new-ticket flow (tickets/new-ticket.js) reuses the same
// delivery→toast mapping after sending a first message on a fresh ticket.
export function notifyReplyDelivery(delivery) {
  if (delivery.emailed) { showToast(delivery.fallback_from ? `Email sent from ${delivery.fallback_from} because the preferred sender was unavailable.` : '✓ Email sent', delivery.fallback_from ? 'warn' : 'success'); return; }
  const msg = {
    no_customer_email:       'Reply saved. Not emailed — no email address on file for this customer.',
    email_suppressed:        'Reply saved. Not emailed — this address previously hard-bounced or was marked spam.',
    postmark_not_configured: 'Reply saved. Outbound email isn’t configured, so it wasn’t sent.',
    no_from:                 'Reply saved. Not emailed — no sender address is configured for this workspace.',
    sending_inbox_unavailable: 'Reply saved but not emailed. The sending inbox changed or is no longer verified. Choose another From inbox.',
    send_failed:             'Reply saved, but the email failed to send. Try again or reach the customer another way.',
    delivery_unconfirmed:    'Delivery could not be confirmed. Check delivery before sending again.',
    already_sent:            'This message has already been sent or is being sent. Refresh the ticket to check delivery.',
  }[delivery.reason] || 'Reply saved, but it wasn’t emailed.';
  showToast(msg, delivery.reason === 'send_failed' ? 'error' : 'warn', 6000);
}

// ─── data-action registrations (sidebar) ─────────────────────────────────────
// First slice of the detail.js event-delegation migration. Sidebar
// handlers only — toolbar, tags row, message thread, and compose area
// still use inline strings (follow-up PRs). Bridge namespace can't
// retire until all three slices land.
//
// `td.*` action prefix avoids collisions with other modules. Most
// handlers call locally-imported fns directly. `navTo` still goes
// through `window` (lifts when the Keybindings namespace retires).

registerActions({
  'templateFavourites.insert': ds => {
    if (CURRENT_TICKET !== ds.ticketId || COMPOSE_TAB !== 'reply' || !personalDraftEditable(ds.ticketId) || document.querySelector('#modal-container .modal')) return;
    if (!templateFavourites().pins.has(ds.templateKey)) return;
    void insertMacro(ds.ticketId, CANNED_RESPONSES.findIndex(t => templateKey(t) === ds.templateKey));
  },
  'td.dismissCloseReminder': ds => {
    const t = TICKETS.find(t => t.id === ds.ticketId);
    if (!t || CURRENT_TICKET !== t.id) return;
    void dismissCloseReminder(t);
    document.getElementById('ticket-close-reminder')?.focus();
  },
  'td.retryCloseOnly': async (ds, el) => {
    const id = ds.ticketId, workspace = getWorkspaceId(), jwt = getJwt();
    const current = () => workspace === getWorkspaceId() && jwt === getJwt() && CURRENT_TICKET === id;
    el.disabled = true;
    try {
      const t = await loadTicketDetail(id, { force: true });
      if (!current() || !t) return;
      if (t.status === 'closed' || t.mergedInto) { clearCloseReminder(t); openTicket(id); return; }
      await loadStatusOptions(true);
      if (!current()) return;
      if (!statusOptionsState().ready || !statusChoice('closed')?.is_active) { showToast('Closed status is unavailable. Refresh the status options before closing.'); return; }
      showCloseTickets([id], async succeeded => {
        if (!succeeded.length || !current()) return;
        try { await loadTicketDetail(id, { force: true }); }
        catch { if (current()) showToast('Ticket closed, but its details could not be refreshed. Reload to check the latest details.', 'warn'); }
        if (current()) { updateNavBadges(); openTicket(id); }
      });
    } catch { if (current()) showToast('Could not check the ticket status. Try closing again when the connection is available.', 'error'); }
    finally { if (el.isConnected) el.disabled = false; }
  },
  'td.jumpToLatest': ds => {
    const thread = document.getElementById('thread-' + ds.ticketId);
    if (!thread?.lastElementChild) return;
    restoreMessageScroll(thread);
    // Replace any pending reader anchor while HTML emails are still loading.
    sizeMessageFrames(thread);
  },
  'td.moveInbox': ds => showMoveInbox(ds.ticketId),
  'td.refreshRecipients': (ds) => {
    const ticket = TICKETS.find(t => t.id === ds.ticketId);
    if (!ticket?.replyRecipients) return;
    changeReplyMode(ticket, replyDraft(ticket).mode);
    openTicket(ticket.id);
  },
  'td.savedActivity': ds => showSavedTicketActivity(ds.ticketUuid),
  // Snooze + merge banners
  'td.unsnooze':       (ds) => unsnoozeTicket(ds.ticketId),
  'td.snooze':         (ds) => showSnoozeModal(ds.ticketId),
  'td.unmerge':        (ds) => unmergeTicket(ds.ticketId),
  'td.deleteTicket':   (ds) => deleteTicketPrompt(ds.ticketId),
  'td.openTicket':     (ds) => openTicket(ds.ticketId),
  // AI tags
  // Sidebar info rows / SLA / KB
  'td.showAttach':     (ds) => showAttachPanel(ds.ticketId),
  'td.navTo':          (ds) => navTo(ds.target),
  'td.summarize':      (ds) => summarizeTicket(ds.ticketId),
  'td.clearSummary':   (ds) => clearTicketSummary(ds.ticketId),
  'td.toggleWatch':    (ds) => toggleWatch(ds.ticketId),
  'td.openKB':         (ds) => { setKbSelected(ds.kbId); navTo('kb'); },
  'td.refreshKB':      (ds) => refreshTicketKbSuggestions(ds.ticketId),
  // Time tracking
  'td.logTime':        (ds) => showLogTimeModal(ds.ticketId),
  'td.removeTime':     (ds) => removeTimeEntry(ds.ticketId, ds.entryId),
  // Linked tickets
  'td.linkTicket':     (ds) => showLinkTicketModal(ds.ticketId),
  'td.mergeTicket':    (ds) => showMergeTicketModal(ds.ticketId),
  'td.unlink':         (ds) => unlinkTicket(ds.ticketId, ds.linkedId),
  // Customer panel
  'td.noteHistory': (ds) => {
    if (!window.isAdmin()) return;
    const t = TICKETS.find(x => x.id === ds.ticketId);
    const m = ds.noteId ? t?.msgs.find(x => x._uuid === ds.noteId) : !t?._uuid ? t?.msgs[Number(ds.msgIdx)] : null;
    if (m?.r === 'note') return showNoteHistory(t._uuid ? `/api/v1/tickets/${t._uuid}/messages/${m._uuid}/history` : null, m.revisions);
  },
  'td.editNote': (ds) => editTicketNote(ds),
  'td.openCustomer':   (ds) => openCustomerModal(ds.custId),
  'td.editContact':    (ds) => showContactDetailsModal(ds.custId),
  // Per-ticket privacy actions resolve the customer through the shared dialog.
  'td.gdprErasure':    () => showGDPRModal(CURRENT_TICKET, 'erase'),
  'td.gdprExport':     () => showGDPRModal(CURRENT_TICKET),
  // Toolbar
  'td.openTicketsList':() => renderPage('tickets'),
  'td.editSubject': (ds) => editTicketSubject(ds.ticketId),
  'td.saveDraftAndExit': (ds) => saveDraftAndExit(ds.ticketId),
  'td.resolveDraft': (ds) => showDraftConflict(ds.ticketId),
  'td.useSyncedDraft': async (ds) => {
    if (ds.workspace !== getWorkspaceId() || ds.user !== SESSION.userId) return;
    try { await resolvePersonalDraft(ds.ticketId, ds.tab, false); closeModal(); }
    catch (error) { showToast(error.message, 'error'); }
  },
  'td.prev':           () => prevNextTicket(-1),
  'td.next':           () => prevNextTicket(1),
  'td.macroModal':     (ds) => showApplyMacroModal(ds.ticketId),
  'td.runRules':       (ds) => runAssignmentRulesOnTicket(ds.ticketId),
  'td.quickStatus':    (ds) => quickStatus(ds.ticketId, ds.status),
  'td.backfillSentiment': (ds) => backfillTicketSentiment(ds.ticketId),
  // Tags row
  'td.removeTag':      (ds) => removeTicketTag(ds.ticketId, ds.tag),
  // Message thread
  'td.originalConversation': (ds) => toggleThreadTranslate(ds.ticketId, false),
  'td.retryCustomerLanguage': (ds) => retryCustomerLanguage(ds.ticketId),
  'td.translatedConversation': (ds) => toggleThreadTranslate(ds.ticketId, true),
  'td.showSentText':   (ds) => showSentTextModal(ds.ticketId, parseInt(ds.msgIdx, 10)),
  'td.showRemoteImages': (ds) => { enableRemoteImages(ds.ticketId, parseInt(ds.msgIdx, 10)); openTicket(ds.ticketId); },
  // Compose area
  'td.setComposeTab':  (ds) => setComposeTab(ds.tab, ds.ticketId),
  'td.insertVar':      (ds) => insertVar(ds.ticketId, ds.token),
  'td.macroPanel':     (ds) => showMacroPanel(ds.ticketId),
  'td.saveTemplate':   (ds) => saveReplyAsTemplate(ds.ticketId, ds.msgIdx === undefined ? undefined : Number(ds.msgIdx)),
  'td.toggleReplyCc': (ds, el) => {
    const field = document.getElementById(`reply-cc-field-${ds.ticketId}`);
    const input = document.getElementById(`reply-cc-${ds.ticketId}`);
    if (!field || !input) return;
    field.hidden = !field.hidden && !input.value.trim();
    el.setAttribute('aria-expanded', String(!field.hidden));
    if (!field.hidden) input.focus({ preventScroll: true });
  },
  // GDPR modal lives in customers/modals.js. The detail↔modals↔customers/index
  // cycle (customers/index→detail edge from #127) is tolerated — the binding
  // is only used inside this closure, never at module top level.
  'td.gdprModal':      (ds) => showGDPRModal(ds.ticketId),
  'td.toggleAIMenu':   (ds) => toggleAIMenu(ds.ticketId),
  'td.aiAction':       (ds) => aiAction(ds.ticketId, ds.verb),
  'td.similarReplies': (ds) => showPreviousReplies(ds.ticketId),
  'td.unmarkSpam':     (ds) => unmarkSpamContact(TICKETS.find(t => t.id === ds.ticketId)?.customerId, () => { if (CURRENT_TICKET === ds.ticketId) openTicket(ds.ticketId); }),
  'td.loadSharedAiDraft': (ds) => { if(activateSharedAiDraft(ds.ticketId))openTicket(ds.ticketId); },
  'td.send':           (ds) => sendCompose(ds.ticketId),
  'td.sendWithoutAI':  (ds) => { hideSendMenu(ds.ticketId); return sendCompose(ds.ticketId, true); },
  'td.toggleSendMenu': (ds) => toggleSendMenu(ds.ticketId),
  'td.sendAnd':        (ds) => sendComposeAnd(ds.ticketId, ds.status),
});

registerChangeActions({
  'td.replyFrom': (ds, el) => {
    const ticket = TICKETS.find(t => t.id === ds.ticketId);
    if (ticket) saveDraftRecipients(ticket.id, { ...replyDraft(ticket), sending_channel_id: el.value || null,
      sending_address: ticket.replyRecipients?.sending_inboxes?.find(inbox => inbox.id === el.value)?.address || null });
  },
  'td.replyMode': (ds, el) => {
    const t = TICKETS.find(t => t.id === ds.ticketId);
    if (!t?.replyRecipients) return;
    changeReplyMode(t, el.value);
    openTicket(t.id);
    document.getElementById(`reply-mode-${t.id}`)?.focus({ preventScroll: true });
  },
  'td.setCategory': async (ds, el) => {
    const t = TICKETS.find(x => x.id === ds.ticketId);
    el.disabled = true;
    const changed = await changeTicketCategory(ds.ticketId, el.value);
    el.disabled = false;
    if (t && TICKETS.includes(t) && CURRENT_TICKET === ds.ticketId) {
      if (changed) openTicket(ds.ticketId);
      else el.value = ticketCategoryKey(t) || '';
    }
  },
  'td.setStatus':            (ds, el) => changeTicketStatus(ds.ticketId, el.value),
  'td.setPriority':          (ds, el) => changeTicketPriority(ds.ticketId, el.value),
  'td.setAgent':             (ds, el) => changeTicketAgent(ds.ticketId, el.value),
  'td.toggleThreadTranslate':(ds, el) => toggleThreadTranslate(ds.ticketId, el.checked),
  'td.setCustomerLang':      (ds, el) => setCustomerLanguage(ds.ticketId, el.value),
  'td.toggleAutoTranslate':  (ds, el) => toggleAutoTranslateReplies(ds.ticketId, el.checked),
});

registerInputActions({
  'td.replyCc': (ds, el) => {
    const t = TICKETS.find(t => t.id === ds.ticketId);
    if (t) saveDraftRecipients(t.id, { ...replyDraft(t), cc: el.value });
  },
  'td.composeInput': (ds) => onComposeInput(ds.ticketId),
});

// ─── Module-internal keydown + focusout dispatch ─────────────────────────────
// Two events the shared harness doesn't dispatch — sparse callsites that
// don't justify extending the harness. Both are document-level listeners
// that route by element class/dataset.
//
//  - keydown: compose textarea mention navigation, handled by mentions.js.
//  - focusout: compose textarea (when focus leaves, schedule a hide of the
//    mention dropdown — needed because `blur` doesn't bubble so a document
//    listener on `blur` wouldn't fire; `focusout` is the bubbling counterpart).
document.addEventListener('keydown', e => {
  const el = e.target;
  // Compose textarea mention-dropdown navigation
  if (el instanceof HTMLTextAreaElement && el.classList.contains('compose-area') && el.dataset.ticketId) {
    mentionDropdownKey(e, el.dataset.ticketId);
  }
});

document.addEventListener('focusout', e => {
  const el = e.target;
  if (el instanceof HTMLTextAreaElement && el.classList.contains('compose-area')) {
    // Delay so a click on a mention-dropdown item lands before the dropdown
    // hides. Matches the original inline `onblur="setTimeout(hide, 150)"`.
    setTimeout(hideMentionDropdown, 150);
  }
});

document.addEventListener('draft:status', ({ detail }) => {
  if (CURRENT_TICKET !== detail.id || COMPOSE_TAB !== detail.tab) return;
  const label = document.getElementById('draft-status-' + detail.id);
  if (label) label.textContent = draftSyncStatus(detail.id, detail.tab);
  const button = document.getElementById('draft-conflict-' + detail.id);
  if (button) button.hidden = !draftHasConflict(detail.id, detail.tab);
});
document.addEventListener('draft:restored', ({ detail }) => {
  if (CURRENT_TICKET === detail.id) openTicket(detail.id);
});
document.addEventListener('draft:cleared', ({detail}) => {
  if (detail.userId && detail.userId!==SESSION?.userId) return;
  clearCachedComposers(detail.id);
  if (!CURRENT_TICKET || (detail.id && detail.id!==CURRENT_TICKET)) return;
  clearComposer(CURRENT_TICKET);
  closeModal();
  openTicket(CURRENT_TICKET);
});
for (const event of ['online', 'focus']) window.addEventListener(event, () => {
  retryPersonalDrafts();
  if (CURRENT_TICKET) for (const tab of ['reply','note']) void refreshPersonalDraft(CURRENT_TICKET, tab);
});
