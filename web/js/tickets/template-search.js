export function templateCategory(template) {
  return template.category?.trim() || 'Uncategorised';
}

export function templateCategories(templates) {
  return [...new Set(templates.map(templateCategory))].sort((a, b) => a.localeCompare(b));
}

export function filterTemplates(templates, query = '', category = '') {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return templates.filter(template => {
    if (category && templateCategory(template) !== category) return false;
    const text = `${template.name || ''} ${templateCategory(template)} ${template.subject || ''} ${template.text || template.body || ''}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  });
}

// ─── Ordering for a ticket ───────────────────────────────────────────────
// Built in (no AI): templates written in the customer's language come first,
// and the few whose words overlap most with the ticket are marked Suggested.

// Everyday words say nothing about the topic. Words under four letters are
// dropped separately, which removes most function words in any language.
const FILLER = new Set(('what when where which while with without have having from this that these those your yours about please hello thanks thank '
  + 'does doing done will would could should there their them then than been being into over after before because just also very more most some only '
  + 'still need needs want wants like know cannot dont didnt help dear regards team support customer ticket reply name brand agent '
  + 'para como porque donde cuando pero esta este esto estoy tengo tiene puedo quiero favor hola gracias').split(' '));
const SUGGESTION_LIMIT = 3;

export function topicWords(text) {
  return new Set((String(text || '').toLocaleLowerCase().match(/[\p{L}\p{N}]{4,40}/gu) || []).filter(word => !FILLER.has(word)));
}

/**
 * Order templates for one ticket. `language` is the customer's language (or
 * null when unknown) and `text` the ticket subject plus the customer's latest
 * message. Returns [{ template, suggested, languageMatch }], suggested first,
 * then the customer's language, then any-language, then other languages
 * (when the customer's language is unknown, language is ignored).
 * The input order is kept within each group. Nothing is hidden.
 */
export function arrangeTemplatesForTicket(templates, { language = null, text = '' } = {}) {
  const wanted = topicWords(text);
  const rows = templates.map((template, index) => {
    // With no known customer language, a template's language tells us nothing:
    // keep the library's order and let any template be suggested.
    const group = !language || !template.language ? 1 : template.language === language ? 0 : 2;
    let score = 0;
    if (wanted.size && group !== 2) {
      const title = topicWords(`${template.name || ''} ${template.category || ''}`);
      const body = topicWords(template.text || template.body || '');
      // A shared word in the name or category says more than one in the body.
      for (const word of wanted) score += title.has(word) ? 2 : body.has(word) ? 1 : 0;
    }
    return { template, index, group, score, languageMatch: group === 0, suggested: false };
  });
  rows.filter(row => row.score >= 2).sort((a, b) => b.score - a.score || a.group - b.group || a.index - b.index)
    .slice(0, SUGGESTION_LIMIT).forEach(row => { row.suggested = true; });
  return rows.sort((a, b) => Number(b.suggested) - Number(a.suggested) || (a.suggested ? b.score - a.score : 0) || a.group - b.group || a.index - b.index)
    .map(({ template, suggested, languageMatch }) => ({ template, suggested, languageMatch }));
}
