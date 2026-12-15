// Past replies to similar questions. The search is built in (keyword match on
// the server): no AI call and no AI credit, so it works when credit has run out.
import { TICKETS } from '../core/data.js';
import { COMPOSE_TAB } from '../core/state.js';
import { apiGet, getJwt, getWorkspaceId } from '../core/api-client.js';
import { can } from '../core/permissions.js';
import { showModal, closeModal } from '../core/modal.js';
import { registerActions } from '../core/event-delegation.js';
import { appendTemplate } from '../tickets/template-content.js';
import { aiAction } from './reply.js';

// The list on screen, kept so "Use this reply" never trusts text from the DOM.
let shown = { ticketId: null, examples: [] };
// Only the latest search may paint; an earlier one that is still running is ignored.
let latestSearch = 0;

function listHtml(ticketId, examples) {
  // "Write with AI" drafts from these same matches, so it is pointless without any.
  if (!examples.length) {
    return `<p>No similar questions were found in resolved or closed tickets for this brand and market.</p>
      <p style="color:var(--ink3)">The search matches words in the customer's question, so it will not find replies written in another language or worded very differently.</p>`;
  }
  const ai = can('tools.ai')
    ? `<button type="button" class="btn btn-sm" data-action="previousReplies.writeWithAi" data-ticket-id="${window.escAttr(ticketId)}">Write with AI</button>` : '';
  return `<p>Past replies to similar questions, found by matching words in the customer's question. Check each one before sending: it may contain outdated advice.</p>
    ${examples.map((e, i) => `<div class="previous-reply" style="border:1px solid var(--rule);border-radius:8px;padding:12px;margin:12px 0">
      <div style="font-weight:600">${window.escHtml(e.id)} · ${window.escHtml(e.title)}</div>
      <p style="margin:6px 0;overflow-wrap:anywhere"><span style="color:var(--ink3)">Customer asked:</span> ${window.escHtml(e.question)}</p>
      <blockquote style="white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0">${window.escHtml(e.reply)}</blockquote>
      ${e.truncated
        // Only the start of a long reply is held here; inserting it would cut the customer off mid-message.
        ? `<p style="color:var(--ink3)">This reply is longer than shown here, so it cannot be inserted. Open ${window.escHtml(e.id)} to read and copy the full reply.</p>`
        : `<button type="button" class="btn btn-sm btn-solid" data-permission="tickets.reply" data-action="previousReplies.use" data-ticket-id="${window.escAttr(ticketId)}" data-index="${i}">Use this reply</button>`}
    </div>`).join('')}${ai}`;
}

export async function showPreviousReplies(ticketId) {
  const ticket = TICKETS.find(x => x.id === ticketId);
  if (!ticket?._uuid) return;
  const workspace = getWorkspaceId(), jwt = getJwt();
  const search = ++latestSearch;
  shown = { ticketId, examples: [] };
  showModal('Similar replies', '<p id="previous-replies-status" role="status">Looking for similar replies…</p>', null, null, true);
  const status = document.getElementById('previous-replies-status');
  let body, examples = [];
  try {
    const result = await apiGet(`/api/v1/tickets/${ticket._uuid}/previous-replies`);
    if (!Array.isArray(result?.examples)) throw new Error('Unexpected response');
    examples = result.examples.filter(e => e && typeof e.reply === 'string' && e.reply.trim()).slice(0, 5);
    body = listHtml(ticketId, examples);
  } catch (error) {
    body = `<p role="alert">${window.escHtml(error?.status === 403 ? 'Your role does not allow viewing other tickets.'
      : error?.status === 429 ? 'Too many searches. Wait a minute, then try again.'
      : error?.status === 409 ? 'This ticket changed while searching. Close this and try again.'
      : 'Could not load similar replies. Your draft has not changed. Try again.')}</p>`;
  }
  // Only paint into the modal this search opened, for the same signed-in brand.
  if (search !== latestSearch || workspace !== getWorkspaceId() || jwt !== getJwt()) return;
  shown = { ticketId, examples };
  const host = status?.isConnected ? status.closest('.modal-body') : null;
  if (host && status === document.getElementById('previous-replies-status')) host.innerHTML = body;
}

async function usePreviousReply(ds) {
  const ticket = TICKETS.find(x => x.id === ds.ticketId);
  const example = shown.ticketId === ds.ticketId ? shown.examples[Number(ds.index)] : null;
  if (!ticket || !example || example.truncated) return;
  if (COMPOSE_TAB !== 'reply') { closeModal(); return; }
  // The template preview makes the agent fill in {name}-style placeholders.
  await appendTemplate(ticket, { text: example.reply, html: null });
}

function writeWithAi(ds) {
  closeModal();
  return aiAction(ds.ticketId, 'similar');
}

registerActions({ 'previousReplies.use': usePreviousReply, 'previousReplies.writeWithAi': writeWithAi });
