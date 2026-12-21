import { env } from './env.js';
import { safeError } from './diagnostics.js';
import { detectLanguageLocal, SUPPORTED_LANGUAGES, type SupportedLanguage } from './language-detection.js';

// Built-in translation: our own service (translate/ in this repo) running open
// models. No provider, no workspace credit, and the text never leaves our
// servers. Unsupported languages fail without calling a paid provider.
export const BUILT_IN_TRANSLATE_MODEL = 'built-in-translate';

// Language name -> the code the translation service uses. A language works
// once the service has its models loaded; nothing else changes here.
const LANGUAGE_CODES: Partial<Record<SupportedLanguage, string>> = {
  English: 'en', Spanish: 'es', French: 'fr', German: 'de', Italian: 'it', Portuguese: 'pt', Dutch: 'nl',
  Swedish: 'sv', Norwegian: 'nb', Danish: 'da', Finnish: 'fi', Polish: 'pl', Czech: 'cs', Hungarian: 'hu',
  Romanian: 'ro', Greek: 'el', Russian: 'ru', Ukrainian: 'uk', Turkish: 'tr', Arabic: 'ar', Hebrew: 'he',
  Hindi: 'hi', Japanese: 'ja', 'Mandarin Chinese': 'zh', Korean: 'ko', Thai: 'th', Vietnamese: 'vi', Indonesian: 'id',
};

// The language list is a tiny lookup: a service that does not answer it at
// once is treated as down, so callers can report the failure promptly.
const LANGUAGES_TTL_MS = 10 * 60 * 1000, LANGUAGES_RETRY_MS = 30 * 1000, TIMEOUT_MS = 20000, LANGUAGES_TIMEOUT_MS = 2000;
const MAX_TEXTS = 80, MAX_CHARS = 40000;
const MIN_PASSAGE_CHARS = 40;
let loaded: { at: number; ttl: number; pairs: Set<string> } | null = null;
let loading: Promise<Set<string>> | null = null;

const isLanguage = (value: unknown): value is SupportedLanguage =>
  typeof value === 'string' && (SUPPORTED_LANGUAGES as readonly string[]).includes(value);

async function call(path: string, body?: unknown, timeout = TIMEOUT_MS) {
  const response = await fetch(env.TRANSLATE_URL + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(env.TRANSLATE_API_KEY ? { Authorization: `Bearer ${env.TRANSLATE_API_KEY}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`Translation service answered ${response.status}`);
  return response.json() as Promise<unknown>;
}

/** The "source>target" code pairs the service can translate right now. */
async function loadedPairs() {
  if (!env.TRANSLATE_URL) return new Set<string>();
  if (loaded && Date.now() - loaded.at < loaded.ttl) return loaded.pairs;
  // One lookup at a time: everyone arriving meanwhile shares its answer.
  loading ||= fetchPairs().finally(() => { loading = null; });
  return loading;
}

async function fetchPairs() {
  const pairs = new Set<string>();
  let ttl = LANGUAGES_TTL_MS;
  try {
    const list = await call('/languages', undefined, LANGUAGES_TIMEOUT_MS);
    if (!Array.isArray(list)) throw new Error('Unexpected language list');
    for (const item of list) {
      if (typeof item?.code !== 'string' || !Array.isArray(item.targets)) continue;
      for (const target of item.targets) if (typeof target === 'string') pairs.add(`${item.code}>${target}`);
    }
  } catch (error) {
    // Remember an outage briefly instead of repeating the failed lookup.
    console.warn('[builtin-translate] language list unavailable:', safeError(error));
    ttl = LANGUAGES_RETRY_MS;
  }
  loaded = { at: Date.now(), ttl, pairs };
  return pairs;
}

export type BuiltinTranslation = { texts: string[]; flagged: boolean };

export const builtinTranslate = {
  /** Test hook: forget the cached language list. */
  reset() { loaded = null; loading = null; },

  /** Language names the service can translate between, for the status endpoint. */
  async languages(): Promise<SupportedLanguage[]> {
    const pairs = await loadedPairs();
    const codes = new Set([...pairs].flatMap(pair => pair.split('>')));
    return SUPPORTED_LANGUAGES.filter(name => codes.has(LANGUAGE_CODES[name] || ''));
  },

  /**
   * Translates the texts into `target`, or returns null when the built-in
   * service cannot do this request (not configured, language not loaded,
   * source language unknown, service down, or an incomplete answer). Null
   * means translation is unavailable; it never calls a paid provider.
   * `flagged` is true when a safety check failed in the service (for example
   * a number missing from the result) and the reader should be warned.
   * `keep` lists phrases that must survive as written (the brand name).
   */
  async translate(texts: string[], target: string, source?: string, keep: string[] = [], fragmented = false): Promise<BuiltinTranslation | null> {
    try {
      if (!env.TRANSLATE_URL || !isLanguage(target)) return null;
      if (!texts.length || texts.length > MAX_TEXTS || texts.reduce((n, t) => n + t.length, 0) > MAX_CHARS) return null;
      // The caller's stated source wins. Otherwise each text is read on its own
      // (an email subject and a saved footer can be in different languages);
      // a text too short to judge takes the language of the others only when
      // they all agree. A mixed batch with an unreadable text is not guessed.
      const own = texts.map(text => isLanguage(source) ? source : detectLanguageLocal(text));
      // Names in greetings can look like another language. Only formatted
      // fragments share context; independent subjects/footers must not do so.
      if (fragmented && !isLanguage(source)) {
        const passages = texts.flatMap((text, i) => text.trim().length >= MIN_PASSAGE_CHARS ? [own[i]] : []);
        const context = new Set(passages);
        const language = context.size === 1 ? passages[0] : undefined;
        if (isLanguage(language)) {
          texts.forEach((text, i) => { if (text.trim().length < MIN_PASSAGE_CHARS) own[i] = language; });
        }
      }
      const known = new Set(own.filter(isLanguage));
      const overall = known.size === 1 ? [...known][0] : texts.length === 1 ? own[0] : null;
      const sources = own.map(language => isLanguage(language) ? language : overall);
      if (!sources.every(isLanguage)) return null;
      const targetCode = LANGUAGE_CODES[target];
      const pairs = await loadedPairs();
      const out = [...texts];
      let flagged = false;
      for (const from of new Set(sources as SupportedLanguage[])) {
        if (from === target) continue;
        const sourceCode = LANGUAGE_CODES[from];
        if (!sourceCode || !targetCode || !pairs.has(`${sourceCode}>${targetCode}`)) return null;
        const indexes = sources.flatMap((language, i) => language === from ? [i] : []);
        const kept = [...new Set(keep.map(k => k.trim()).filter(k => k.length >= 2 && k.length <= 100))].slice(0, 20);
        const answer = await call('/translate', { q: indexes.map(i => texts[i]), source: sourceCode, target: targetCode, keep: kept }) as
          { translatedText?: unknown; flagged?: unknown };
        const got = answer?.translatedText, flags = answer?.flagged;
        // The safety flags are part of the answer: without one per text there
        // is no evidence the checks ran, so the result is not used.
        if (!Array.isArray(got) || got.length !== indexes.length
          || got.some((text, n) => typeof text !== 'string' || (texts[indexes[n]].trim() && !text.trim()))
          || !Array.isArray(flags) || flags.length !== indexes.length || flags.some(value => typeof value !== 'boolean')) {
          throw new Error('Incomplete translation');
        }
        indexes.forEach((i, n) => { out[i] = got[n] as string; });
        flagged = flagged || flags.some(Boolean);
      }
      return { texts: out, flagged };
    } catch (error) {
      console.warn('[builtin-translate] unavailable:', safeError(error));
      return null;
    }
  },
};
