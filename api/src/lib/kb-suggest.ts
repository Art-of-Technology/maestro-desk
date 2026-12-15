import { getDb } from './db.js';
import { knowledgeTerms, marketCode } from './knowledge-context.js';

export interface KbSuggestion {
  article_id: string;
}

export interface KbSuggestResult {
  suggestions: KbSuggestion[];
}

// Words that say nothing about the topic. Short words (under four letters) are
// dropped separately, which removes most function words in any language. The
// last group is the header every imported article starts with.
const FILLER = new Set(('what when where which while with without have having from this that these those your yours about please hello thanks thank '
  + 'does doing done will would could should there their them then than been being into over after before because just also very more most some only '
  + 'still need needs want wants like know cannot cant dont didnt doesnt wont havent hasnt isnt arent wasnt were they here help '
  + 'para como porque donde cuando pero esta este esto estoy tengo tiene puedo quiero favor hola gracias '
  + 'source language jurisdiction specified imported').split(' '));
const MAX_TERMS = 12;
const MAX_CANDIDATES = 60;

export function suggestionTerms(question: string) {
  return knowledgeTerms(question.slice(0, 4000)).filter(term => term.length >= 4 && !FILLER.has(term)).slice(0, MAX_TERMS);
}

/**
 * Suggest up to three published KB articles for a portal customer's question.
 *
 * Built in: a keyword match in Postgres, with no AI provider call and no
 * workspace credit, so the portal keeps suggesting when AI credit runs out.
 *
 * An article must share at least two topic words with the question (one, if
 * the question only has one). The more words it shares the higher it ranks,
 * and a word in the title counts twice.
 *
 * The portal does not know the customer's market. When the matches include
 * articles written for different markets, the market-specific ones are left
 * out, because which one applies cannot be told. When every market-specific
 * match is for the same market (a single-market brand), they are kept.
 */
export async function suggestKbForQuestion(args: {
  workspaceId: string;
  question:    string;
}): Promise<KbSuggestResult> {
  const terms = suggestionTerms(args.question);
  if (!terms.length) return { suggestions: [] };
  const sql = getDb();
  const query = terms.join(' | ');
  const rows = await sql<{ display_id: string; markets: string[] | null }[]>`
    with candidates as (
      select a.id, a.display_id, a.title, a.category, a.updated_at, a.search_document,
        ts_rank(a.search_document, to_tsquery('simple', ${query})) as rank
      from kb_articles a
      where a.workspace_id = ${args.workspaceId} and a.status = 'published'
        and a.search_document @@ to_tsquery('simple', ${query})
      order by rank desc, a.updated_at desc, a.id
      limit ${MAX_CANDIDATES}
    ), scored as (
      select c.display_id, c.rank, c.updated_at, c.id,
        (select count(*) from unnest(${terms}::text[]) term
          where c.search_document @@ to_tsquery('simple', term))::int as matched,
        (select count(*) from unnest(${terms}::text[]) term
          where heading.words @@ to_tsquery('simple', term))::int as title_matched,
        -- Every market any of the article's sources, its category or its
        -- title names. One market-specific source marks the whole article.
        (select array_agg(distinct market) from (
            select upper(coalesce(nullif(trim(s.jurisdiction), ''),
              substring(s.language from '^[a-z]{2}-([a-z]{2})$'),
              substring(s.locator from '^https?://[^/]+/[a-z]{2}-([a-z]{2})(/|$)'))) as market
            from knowledge_sources s
            where s.article_id = c.id and s.workspace_id = ${args.workspaceId}
            union all select upper(substring(c.category from ' · [a-z]{2}-([a-z]{2})$'))
            union all select upper(substring(c.title from '^\\[[a-z]{2}-([a-z]{2})\\]'))
          ) named where market is not null and market not in ('GLOBAL', 'ALL')) as markets
      from candidates c
      cross join lateral (select to_tsvector('simple', c.title) as words) heading
    )
    select display_id, markets from scored
    where matched >= ${Math.min(2, terms.length)}
    order by matched + title_matched desc, rank desc, updated_at desc, id`;
  // Markets are counted across every scored match (at most MAX_CANDIDATES), not
  // just the best few, so a lower-ranked article for another market still counts.
  const markets = new Set(rows.flatMap(row => row.markets ?? []).map(marketCode));
  const usable = markets.size > 1 ? rows.filter(row => !row.markets?.length) : rows;
  return { suggestions: usable.slice(0, 3).map(row => ({ article_id: row.display_id })) };
}
