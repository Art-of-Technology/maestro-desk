import { genericDetails, keywordExamples, previousReplyMaterial, searchReplyHistory } from './previous-replies.js';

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
  return { ...context, examples };
}
