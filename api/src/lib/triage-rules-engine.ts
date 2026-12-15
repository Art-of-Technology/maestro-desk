import type postgres from 'postgres';
import { safeError } from './diagnostics.js';

// Keyword triage for new tickets. Built in: plain word matching on the subject
// and first message, with no AI provider call and no workspace credit.
//
// What a match may do is deliberately narrow, so a rule can never undo a
// choice an agent or a channel already made:
//   - category: set only when the ticket has none; the first matching rule
//     (lowest position) that names a category wins
//   - priority: raised to the highest priority any matching rule names, and
//     never lowered
//   - tags: up to three, and only tags that exist in the brand's tag list

export interface TriageRule {
  id: string;
  keywords: string[];
  set_category_key: string | null;
  set_priority_key: string | null;
  add_tags: string[];
}
export interface TriageOutcome {
  categoryKey: string | null;
  priorityKey: string;
  tags: string[];
  ruleIds: string[];
}
export const MAX_TRIAGE_TAGS = 3;
// Scripts written without spaces between words: a word boundary means nothing.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

// How much of each field is read. The settings screen's test box accepts the
// same amount, so what an admin tests is what a ticket gets.
export const MAX_TRIAGE_TEXT = 20000;

// Lower case, no Latin accents ("depósito" matches "deposito"), one kind of
// apostrophe and single spaces, so a keyword matches however it was typed.
export function normaliseTriageText(text: string) {
  let value = String(text || '');
  if (value.length > MAX_TRIAGE_TEXT) {
    // Never cut mid-word: half of "better" must not be read as "bet". Step
    // back to the start of the cut word (one pass). Scripts written without
    // spaces can be cut anywhere, and a "word" longer than 200 characters is
    // not a word, so it is cut where it stands.
    let end = MAX_TRIAGE_TEXT;
    const breaks = (ch: string) => /\s/u.test(ch) || UNSPACED.test(ch);
    if (!breaks(value[end])) {
      const floor = end - 200;
      while (end > floor && !breaks(value[end - 1])) end--;
      if (end === floor) end = MAX_TRIAGE_TEXT;
    }
    value = value.slice(0, end);
  }
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFKC')
    .toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'").replace(/\s+/g, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Whole words and phrases only: "bet" does not match "better". */
export function keywordMatches(normalisedText: string, keyword: string) {
  const wanted = normaliseTriageText(keyword);
  if (!wanted) return false;
  const first = wanted[0], last = wanted[wanted.length - 1];
  for (let at = normalisedText.indexOf(wanted); at !== -1; at = normalisedText.indexOf(wanted, at + 1)) {
    const before = normalisedText[at - 1], after = normalisedText[at + wanted.length];
    const startsClean = !before || !WORD_CHAR.test(before) || !WORD_CHAR.test(first) || UNSPACED.test(first);
    const endsClean = !after || !WORD_CHAR.test(after) || !WORD_CHAR.test(last) || UNSPACED.test(last);
    if (startsClean && endsClean) return true;
  }
  return false;
}

/**
 * Pure: which rules match, and what they change. `rules` must be in position
 * order. `priorityRank` maps a priority key to its rank (higher is more urgent);
 * `knownTags` is the brand's tag list.
 */
export function evaluateTriageRules(rules: TriageRule[], text: { subject: string; body: string },
  current: { categoryKey: string | null; priorityKey: string },
  priorityRank: Map<string, number>, knownTags: Set<string>): TriageOutcome {
  // Checked separately, so a phrase cannot match across the end of the subject
  // and the start of the message.
  const subject = normaliseTriageText(text.subject), body = normaliseTriageText(text.body);
  const outcome: TriageOutcome = { categoryKey: current.categoryKey, priorityKey: current.priorityKey, tags: [], ruleIds: [] };
  if (!subject && !body) return outcome;
  for (const rule of rules) {
    if (!rule.keywords.some(keyword => keywordMatches(subject, keyword) || keywordMatches(body, keyword))) continue;
    outcome.ruleIds.push(rule.id);
    if (!outcome.categoryKey && rule.set_category_key) outcome.categoryKey = rule.set_category_key;
    const wanted = rule.set_priority_key ? priorityRank.get(rule.set_priority_key) : undefined;
    if (wanted !== undefined && wanted > (priorityRank.get(outcome.priorityKey) ?? -Infinity)) outcome.priorityKey = rule.set_priority_key!;
    for (const tag of rule.add_tags) {
      if (outcome.tags.length < MAX_TRIAGE_TAGS && knownTags.has(tag) && !outcome.tags.includes(tag)) outcome.tags.push(tag);
    }
  }
  return outcome;
}

export type Sql = postgres.Sql<any> | postgres.TransactionSql<any>;

export async function loadTriageContext(sql: Sql, workspaceId: string, includeInactive = false) {
  const rules = await sql<(TriageRule & { status: string; name: string; display_id: string })[]>`
    select r.id, r.display_id, r.name, r.status, r.keywords, r.set_priority_key, r.add_tags,
      -- A category that has since been switched off is not given to new tickets.
      (select c.key from ticket_categories c where c.workspace_id = r.workspace_id
        and c.key = r.set_category_key and c.is_active) as set_category_key
    from triage_rules r
    where r.workspace_id = ${workspaceId} ${includeInactive ? sql`` : sql`and r.status = 'active'`}
    order by r.position, r.created_at, r.id`;
  if (!rules.length) return { rules, priorityRank: new Map<string, number>(), knownTags: new Set<string>() };
  const priorities = await sql<{ key: string; sort_order: number }[]>`
    select key, sort_order from ticket_priorities where workspace_id = ${workspaceId}`;
  const wantedTags = [...new Set(rules.flatMap(rule => rule.add_tags))];
  const tags = wantedTags.length ? await sql<{ tag: string }[]>`
    select tag from tag_library where workspace_id = ${workspaceId} and tag in ${sql(wantedTags)}` : [];
  return { rules, priorityRank: new Map(priorities.map(p => [p.key, p.sort_order])), knownTags: new Set(tags.map(t => t.tag)) };
}

/**
 * Run the brand's active rules for a ticket that is about to be created.
 * Never throws: a broken rule must not stop a customer's message becoming a
 * ticket, so any failure returns the values the caller already had.
 */
export async function triageNewTicket(sql: Sql, workspaceId: string,
  input: { subject: string; body: string; categoryKey: string | null; priorityKey: string }): Promise<TriageOutcome> {
  const unchanged: TriageOutcome = { categoryKey: input.categoryKey, priorityKey: input.priorityKey, tags: [], ruleIds: [] };
  try {
    const context = await loadTriageContext(sql, workspaceId);
    if (!context.rules.length) return unchanged;
    return evaluateTriageRules(context.rules, input, { categoryKey: input.categoryKey, priorityKey: input.priorityKey },
      context.priorityRank, context.knownTags);
  } catch (err) {
    console.error('[triage-rules] evaluation failed:', safeError(err));
    return unchanged;
  }
}

/**
 * Keep rules in step when a tag is renamed or merged (`to` is the new name) or
 * deleted (`to` is null). Without this a rule would silently stop adding it.
 * Runs inside the caller's transaction.
 */
export async function retagTriageRules(sql: Sql, workspaceId: string, from: string, to: string | null) {
  if (to === null) {
    await sql`update triage_rules set add_tags = array_remove(add_tags, ${from})
      where workspace_id = ${workspaceId} and ${from} = any(add_tags)`;
    return;
  }
  await sql`update triage_rules set add_tags = (
      select coalesce(array_agg(tag order by first_at), '{}') from (
        select case when t = ${from} then ${to} else t end as tag, min(at) as first_at
        from unnest(add_tags) with ordinality as u(t, at) group by 1) renamed)
    where workspace_id = ${workspaceId} and ${from} = any(add_tags)`;
}

/** After the ticket exists: add the tags and count the matches. Best effort. */
export async function recordTriageOutcome(sql: Sql, workspaceId: string, ticketId: string, outcome: TriageOutcome) {
  if (!outcome.ruleIds.length) return;
  try {
    if (outcome.tags.length) {
      await sql`insert into ticket_tags (workspace_id, ticket_id, tag)
        select ${workspaceId}, ${ticketId}, l.tag from tag_library l
        where l.workspace_id = ${workspaceId} and l.tag in ${sql(outcome.tags)}
        on conflict (ticket_id, tag) do nothing`;
    }
    await sql`update triage_rules set match_count = match_count + 1, last_match_at = now()
      where workspace_id = ${workspaceId} and id in ${sql(outcome.ruleIds)}`;
  } catch (err) {
    console.error('[triage-rules] recording failed:', safeError(err));
  }
}
