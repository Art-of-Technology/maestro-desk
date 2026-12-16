import { env } from './env.js';
import { safeError } from './diagnostics.js';
import { detectLanguageLocal, SUPPORTED_LANGUAGES, type SupportedLanguage } from './language-detection.js';

// Built-in translation: our own service (translate/ in this repo) running open
// models. No provider, no workspace credit, and the text never leaves our
// servers. Languages the service has not loaded keep using the AI provider.
export const BUILT_IN_TRANSLATE_MODEL = 'built-in-translate';

// Language name -> the code the translation service uses. A language works
// once the service has its models loaded; nothing else changes here.
const LANGUAGE_CODES: Partial<Record<SupportedLanguage, string>> = {
  English: 'en', Spanish: 'es', French: 'fr', German: 'de', Italian: 'it', Portuguese: 'pt', Dutch: 'nl',
  Swedish: 'sv', Norwegian: 'nb', Danish: 'da', Finnish: 'fi', Polish: 'pl', Czech: 'cs', Hungarian: 'hu',
  Romanian: 'ro', Greek: 'el', Russian: 'ru', Ukrainian: 'uk', Turkish: 'tr', Arabic: 'ar', Hebrew: 'he',
  Hindi: 'hi', Japanese: 'ja', 'Mandarin Chinese': 'zh', Korean: 'ko', Thai: 'th', Vietnamese: 'vi', Indonesian: 'id',
};

const LANGUAGES_TTL_MS = 10 * 60 * 1000, LANGUAGES_RETRY_MS = 30 * 1000, TIMEOUT_MS = 20000;
const MAX_TEXTS = 80, MAX_CHARS = 40000;
let loaded: { at: number; ttl: number; pairs: Set<string> } | null = null;

const isLanguage = (value: unknown): value is SupportedLanguage =>
  typeof value === 'string' && (SUPPORTED_LANGUAGES as readonly string[]).includes(value);

async function call(path: string, body?: unknown) {
  const response = await fetch(env.TRANSLATE_URL + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(env.TRANSLATE_API_KEY ? { Authorization: `Bearer ${env.TRANSLATE_API_KEY}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Translation service answered ${response.status}`);
  return response.json() as Promise<unknown>;
}

/** The "source>target" code pairs the service can translate right now. */
async function loadedPairs() {
  if (!env.TRANSLATE_URL) return new Set<string>();
  if (loaded && Date.now() - loaded.at < loaded.ttl) return loaded.pairs;
  const pairs = new Set<string>();
  let ttl = LANGUAGES_TTL_MS;
  try {
    const list = await call('/languages');
    if (!Array.isArray(list)) throw new Error('Unexpected language list');
    for (const item of list) {
      if (typeof item?.code !== 'string' || !Array.isArray(item.targets)) continue;
      for (const target of item.targets) if (typeof target === 'string') pairs.add(`${item.code}>${target}`);
    }
  } catch (error) {
    // Unreachable: treat as "no languages" briefly, so callers fall back at once.
    console.warn('[builtin-translate] language list unavailable:', safeError(error));
    ttl = LANGUAGES_RETRY_MS;
  }
  loaded = { at: Date.now(), ttl, pairs };
  return pairs;
}

export type BuiltinTranslation = { texts: string[]; flagged: boolean };

export const builtinTranslate = {
  /** Test hook: forget the cached language list. */
  reset() { loaded = null; },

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
   * means "use the AI provider instead"; it never throws.
   * `flagged` is true when a safety check failed in the service (for example
   * a number missing from the result) and the reader should be warned.
   */
  async translate(texts: string[], target: string, source?: string): Promise<BuiltinTranslation | null> {
    try {
      if (!env.TRANSLATE_URL || !isLanguage(target)) return null;
      if (!texts.length || texts.length > MAX_TEXTS || texts.reduce((n, t) => n + t.length, 0) > MAX_CHARS) return null;
      // The caller's stated source wins. Otherwise each text is read on its own
      // (an email subject and a saved footer can be in different languages);
      // a text too short to judge takes the language of the batch as a whole.
      const overall = isLanguage(source) ? source : detectLanguageLocal(texts.join('\n'));
      const sources = texts.map(text => {
        if (isLanguage(source)) return source;
        const own = detectLanguageLocal(text);
        return isLanguage(own) ? own : overall;
      });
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
        const answer = await call('/translate', { q: indexes.map(i => texts[i]), source: sourceCode, target: targetCode }) as
          { translatedText?: unknown; flagged?: unknown };
        const got = answer?.translatedText;
        if (!Array.isArray(got) || got.length !== indexes.length
          || got.some((text, n) => typeof text !== 'string' || (texts[indexes[n]].trim() && !text.trim()))) {
          throw new Error('Incomplete translation');
        }
        indexes.forEach((i, n) => { out[i] = got[n] as string; });
        flagged = flagged || (Array.isArray(answer.flagged) && answer.flagged.some(Boolean));
      }
      return { texts: out, flagged };
    } catch (error) {
      console.warn('[builtin-translate] falling back:', safeError(error));
      return null;
    }
  },
};
