// "Save as template" without AI: find the personal or case-specific details in
// a reply and swap each for a {placeholder}. Pure text work, no database.
//
// Every pattern here is fixed and bounded. What an admin types (a phrase to
// keep or to replace) is escaped and matched as plain text, never as a pattern.

export const DETAILS = ['name', 'ticket', 'brand', 'agent', 'email', 'phone', 'username', 'link', 'amount', 'date', 'reference'] as const;
export type Detail = typeof DETAILS[number];
export const MAX_TEMPLATE_TEXT = 20000;
export const MAX_PHRASES = 200;

export type TemplateRuleSettings = {
  disabled: string[];
  keep: string[];
  replace: { phrase: string; placeholder: string }[];
};
export const DEFAULT_SETTINGS: TemplateRuleSettings = { disabled: [], keep: [], replace: [] };

export type DetailContext = {
  ticket?: string | null;
  customer?: { first_name?: unknown; last_name?: unknown; email?: unknown; mobile?: unknown; username?: unknown } | null;
  brand?: string | null;
  /** Full names of the brand's agents. */
  agents?: string[];
};

/** `detail` is a built-in detail, or 'custom' for one of the brand's own phrases. */
export type Segment = { text: string } | { original: string; placeholder: string; detail: Detail | 'custom' };

type Found = { start: number; end: number; placeholder: string | null; detail: Detail | 'custom' | null; rank: number };

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const clean = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
// A phrase matches whole words only, with any run of spaces between its words.
const phrasePattern = (phrase: string) => `(?<![\\p{L}\\p{N}_])${phrase.split(' ').map(escape).join('\\s+')}(?![\\p{L}\\p{N}_])`;

const CURRENCY = '(?:[€$£¥₹]|MX\\$|US\\$|(?:EUR|USD|GBP|MXN|CAD|AUD|NZD|SEK|NOK|DKK|CHF|BRL|ARS|CLP|COP|PEN|JPY|INR|ZAR|PLN|CZK|HUF)(?![\\p{L}\\p{N}]))';
const CURRENCY_WORD = '(?:euros?|euroa|dollars?|dólares|pesos?|pounds?|kronor|kruunua)(?![\\p{L}\\p{N}])';
const NUMBER = '\\d{1,3}(?:[.,\\u00a0 ]\\d{3}){0,5}(?:[.,]\\d{1,2})?|\\d{1,15}(?:[.,]\\d{1,2})?';
const ENGLISH_MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec';
const OTHER_MONTHS = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre'
  + '|tammikuuta|helmikuuta|maaliskuuta|huhtikuuta|toukokuuta|kesäkuuta|heinäkuuta|elokuuta|syyskuuta|lokakuuta|marraskuuta|joulukuuta';
const MONTH = `(?:${ENGLISH_MONTHS}|${OTHER_MONTHS}|${OTHER_MONTHS.split('|').map(m => m[0].toUpperCase() + m.slice(1)).join('|')})`;

// Lower rank wins when two finds start at the same place and are equally long.
const SHAPES: { detail: Detail; rank: number; pattern: RegExp }[] = [
  { detail: 'email', rank: 3, pattern: /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,6}\.[a-z]{2,24}/giu },
  { detail: 'link', rank: 3, pattern: /(?<![\p{L}\p{N}_@.])(?:https?:\/\/|www\.)[^\s<>"'{}]{2,2000}/giu },
  { detail: 'date', rank: 4, pattern: new RegExp(
    '(?<![\\p{L}\\p{N}_./-])(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[./-]\\d{1,2}[./-](?:\\d{4}|\\d{2})'
    + `|\\d{1,2}(?:st|nd|rd|th|\\.)?\\s(?:de\\s)?${MONTH}(?:(?:,?\\s|\\sde\\s)\\d{4})?`
    + `|${MONTH}\\s\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s\\d{4})?)(?![\\p{L}\\p{N}_]|[./-]\\d)`, 'gu') },
  { detail: 'amount', rank: 5, pattern: new RegExp(
    `(?<![\\p{L}\\p{N}_.,])(?:${CURRENCY}\\s?(?:${NUMBER})|(?:${NUMBER})\\s?(?:${CURRENCY}|${CURRENCY_WORD}))(?![\\p{N}])`, 'gu') },
  { detail: 'phone', rank: 6, pattern: /(?<![\p{L}\p{N}_+])\+\d[\d ()-]{6,18}\d(?![\p{L}\p{N}_])/gu },
  // Eight or more digits (single spaces or hyphens between them), or a code of capitals with three or more digits
  // (PAY-88213X). A bonus code such as WELCOME2 is wording, not a reference.
  { detail: 'reference', rank: 7, pattern: /(?<![\p{L}\p{N}_-])(?:\d(?:[ -]?\d){7,30}|(?=(?:[A-Z-]{0,40}\d){3})(?=[0-9-]{0,40}[A-Z])[A-Z0-9][A-Z0-9-]{6,38}[A-Z0-9])(?![\p{L}\p{N}_-])/gu },
];

export function placeholderFor(detail: Detail) { return `{${detail}}`; }

// Filled in by the app when a template is inserted, so one name is enough.
// Every other placeholder is typed in by the agent: two different amounts in
// one reply need two fields ({amount}, {amount_2}).
const AUTOFILLED = new Set<string>(['name', 'ticket', 'brand', 'agent']);
const USERNAME_WORDS = /(?:user\s?name|user|account|usuario|cuenta|käyttäjätunnus|käyttäjä|tunnus)\s*(?:is|es|on)?\s*[:"'“(]?\s*$/iu;
const hasCapital = (value: string) => value !== value.toLowerCase();
const hasCase = (value: string) => value.toLowerCase() !== value.toUpperCase();

/** Splits `text` into plain text and replaced details, in order. */
export function detectDetails(text: string, context: DetailContext = {}, settings: TemplateRuleSettings = DEFAULT_SETTINGS): Segment[] {
  text = text.slice(0, MAX_TEMPLATE_TEXT);
  const on = (detail: Detail) => !settings.disabled.includes(detail);
  const found: Found[] = [];
  type Accept = (value: string, start: number) => boolean;
  const add = (pattern: RegExp, placeholder: string | null, detail: Found['detail'], rank: number, accept?: Accept) => {
    for (const match of text.matchAll(pattern)) {
      let value = match[0];
      // A link at the end of a sentence does not own the full stop.
      if (detail === 'link') value = value.replace(/[.,;:!?)\]]+$/u, '');
      if (value && (!accept || accept(value, match.index))) found.push({ start: match.index, end: match.index + value.length, placeholder, detail, rank });
    }
  };
  const phrases = (values: unknown[], detail: Detail | 'custom', placeholder: string, rank: number, min = 2, exactCase = false, accept?: Accept) => {
    for (const value of new Set(values.map(clean).filter(v => v.length >= min)))
      add(new RegExp(phrasePattern(value), exactCase ? 'gu' : 'giu'), placeholder, detail, rank, accept);
  };
  // A person's name is written with a capital: Will is a name, "we will" is not.
  const writtenAsName: Accept = value => !hasCase(value) || hasCapital(value);

  // Placeholders already in the text are left exactly as they are.
  add(/\{[a-z][a-z0-9_]{0,39}\}/g, null, null, 0);
  for (const rule of settings.replace.slice(0, MAX_PHRASES)) phrases([rule.phrase], 'custom', `{${rule.placeholder}}`, 1, 2);

  const customer = context.customer || {};
  if (on('ticket')) phrases([context.ticket], 'ticket', placeholderFor('ticket'), 2);
  if (on('name')) {
    // {name} is filled with the first name when the template is used, so a
    // surname gets its own placeholder: "Dear Mr Lee" must not become "Dear Mr John".
    const first = clean(customer.first_name), last = clean(customer.last_name);
    if (first && last) phrases([`${first} ${last}`], 'name', '{name} {last_name}', 2, 2, false, writtenAsName);
    phrases([first], 'name', placeholderFor('name'), 2, 2, false, writtenAsName);
    phrases([last], 'name', '{last_name}', 2, 2, false, writtenAsName);
  }
  if (on('email')) phrases([customer.email], 'email', placeholderFor('email'), 2, 5);
  if (on('phone')) phrases([customer.mobile], 'phone', placeholderFor('phone'), 2, 6);
  // A username is matched exactly as stored. One that reads as an ordinary
  // word ("bonus") counts only right after a word such as "username".
  if (on('username')) phrases([customer.username], 'username', placeholderFor('username'), 2, 3, true,
    (value, start) => /[^\p{L}]/u.test(value) || USERNAME_WORDS.test(text.slice(Math.max(0, start - 40), start)));
  // Exactly as the brand writes it: "Lucky" the casino, not "feeling lucky".
  if (on('brand')) phrases([context.brand], 'brand', placeholderFor('brand'), 2, 2, true);
  if (on('agent')) {
    const agents = (context.agents || []).map(clean).filter(Boolean).slice(0, 500);
    phrases(agents.filter(name => name.includes(' ')), 'agent', placeholderFor('agent'), 2, 3, false, writtenAsName);
    // A first name counts only when it is a line by itself: the sign-off.
    for (const first of new Set(agents.map(name => name.split(' ')[0]).filter(name => name.length >= 2)))
      add(new RegExp(`(?<=^[ \\t]*)${escape(first)}(?=[ \\t]*[,.!]?[ \\t]*\\r?$)`, 'gimu'), placeholderFor('agent'), 'agent', 2, writtenAsName);
  }
  // A switched-off shape still claims its text, so that text stays as written:
  // with dates off, 2026-12-18 must not come back as a reference number.
  for (const shape of SHAPES) add(shape.pattern, on(shape.detail) ? placeholderFor(shape.detail) : null, shape.detail, shape.rank);

  // Anything that touches a phrase the brand always keeps stays as written.
  // Words are matched whole ("win" does not keep "Edwin"); a web address also
  // keeps every link that contains it.
  const keptSpans: [number, number][] = [];
  for (const phrase of new Set(settings.keep.slice(0, MAX_PHRASES).map(clean).filter(p => p.length >= 3))) {
    const pattern = /[./:@]/.test(phrase) ? phrase.split(' ').map(escape).join('\\s+') : phrasePattern(phrase);
    for (const match of text.matchAll(new RegExp(pattern, 'giu'))) keptSpans.push([match.index, match.index + match[0].length]);
  }
  // Merged and in order, so the walk below checks each one once.
  keptSpans.sort((a, b) => a[0] - b[0]);
  const kept: [number, number][] = [];
  for (const [start, end] of keptSpans) {
    const previous = kept.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else kept.push([start, end]);
  }
  let keptAt = 0;
  const touchesKept = (start: number, end: number) => {
    while (keptAt < kept.length && kept[keptAt][1] <= start) keptAt++;
    return keptAt < kept.length && kept[keptAt][0] < end;
  };

  // Earliest first; at the same start the longest wins, then the lower rank.
  found.sort((a, b) => a.start - b.start || b.end - a.end || a.rank - b.rank);
  const segments: Segment[] = [];
  // Names already taken: placeholders the text came with, then each one handed
  // out here. A second amount is {amount_2}, or {amount_3} if that is in use.
  const taken = new Set(Array.from(text.matchAll(/\{[a-z][a-z0-9_]{0,39}\}/gi), match => match[0].toLowerCase()));
  const numbered = new Map<string, Map<string, string>>();
  const freeName = (base: string) => {
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.slice(0, -1)}_${n}}`;
    taken.add(name.toLowerCase());
    return name;
  };
  let at = 0;
  const plain = (value: string) => {
    if (!value) return;
    const last = segments.at(-1);
    if (last && 'text' in last) last.text += value; else segments.push({ text: value });
  };
  for (const item of found) {
    if (item.start < at) continue;
    const blocked = !item.placeholder || !item.detail || touchesKept(item.start, item.end);
    if (blocked) { plain(text.slice(at, item.end)); at = item.end; continue; }
    plain(text.slice(at, item.start));
    const original = text.slice(item.start, item.end);
    let placeholder = item.placeholder!;
    if (!AUTOFILLED.has(item.detail!)) {
      const seen = numbered.get(placeholder) ?? numbered.set(placeholder, new Map()).get(placeholder)!;
      // Capitals can matter in a web address; elsewhere "Big Bass" is "big bass".
      const same = item.detail === 'link' ? original : original.toLowerCase().replace(/\s+/g, ' ');
      if (!seen.has(same)) seen.set(same, freeName(placeholder));
      placeholder = seen.get(same)!;
    }
    segments.push({ original, placeholder, detail: item.detail! });
    at = item.end;
  }
  plain(text.slice(at));
  return segments;
}

/** The text with every detail replaced. */
export function replacedText(segments: Segment[]) {
  return segments.map(s => 'text' in s ? s.text : s.placeholder).join('');
}
