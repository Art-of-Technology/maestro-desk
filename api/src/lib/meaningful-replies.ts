import { genericDetails, keywordExamples, previousReplyMaterial, revalidateReplyExamples, searchReplyHistory } from './previous-replies.js';

/**
 * Past replies to questions like the one on this ticket.
 *
 * Built in: a keyword search over resolved and closed tickets for the same
 * brand and market, with no AI provider call and no workspace credit. Customer
 * details in the examples are already replaced with placeholders.
 *
 * Keyword matching only finds history that shares words with the question, so
 * it does not match across languages or different wording.
 */
export async function meaningfulReplies(workspaceId: string, ticketId: string) {
  const context = await previousReplyMaterial(workspaceId, ticketId, false);
  if (!context) return null;
  const safeQuery = genericDetails(context.query, context.ticket, context.ticket.display_id)
    .replace(/\{[a-z_]+\}/g, '').slice(0, 2000);
  const examples = keywordExamples(safeQuery, await searchReplyHistory(workspaceId, context.ticket, safeQuery));
  // The search can take seconds. Check again before anything is returned: the
  // ticket may have changed, or a source customer may have been erased or a
  // source reply edited or deleted in the meantime.
  const current = await previousReplyMaterial(workspaceId, ticketId, false);
  if (!current) return null;
  if (current.query !== context.query || current.ticket.brand !== context.ticket.brand
    || current.ticket.jurisdiction !== context.ticket.jurisdiction) return { ...current, examples: [], changed: true };
  return { ...current, examples: await revalidateReplyExamples(workspaceId, current.ticket, examples), changed: false };
}
