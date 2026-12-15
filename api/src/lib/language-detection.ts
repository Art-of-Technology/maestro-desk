import { eld } from 'eld/medium';

export const SUPPORTED_LANGUAGES = [
  'English','Spanish','French','German','Italian','Portuguese','Dutch','Swedish','Norwegian','Danish','Finnish','Polish','Czech','Hungarian','Romanian','Greek','Russian','Ukrainian','Turkish','Arabic','Hebrew','Hindi','Japanese','Mandarin Chinese','Cantonese','Korean','Thai','Vietnamese','Indonesian',
] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export type LanguageDetectionOutcome = {
  outcome: 'success' | 'indeterminate';
  failureCode: null | 'empty_response' | 'unknown_language' | 'unsupported_response';
};

const supported = new Set(SUPPORTED_LANGUAGES.map(language => language.toLowerCase()));

// Classifies a detector answer for operational reporting, so Insights never
// needs to retain message text.
export function classifyLanguageDetection(text: string): LanguageDetectionOutcome {
  const value = text.trim().toLowerCase();
  if (!value) return { outcome: 'indeterminate', failureCode: 'empty_response' };
  if (value === 'unknown') return { outcome: 'indeterminate', failureCode: 'unknown_language' };
  if (!supported.has(value)) return { outcome: 'indeterminate', failureCode: 'unsupported_response' };
  return { outcome: 'success', failureCode: null };
}

// ─── Built-in detection (no AI provider call) ─────────────────────────────
//
// Scripts that belong to one supported language are decided by counting
// characters. Latin, Cyrillic and Arabic text goes to the statistical detector.
// Anything too short to judge, or in a language we do not support, is
// "Unknown": the agent then chooses the language, which is safer than a guess.

// The detector has no separate Indonesian model; its Malay model matches
// Indonesian text, and Malay itself is not a supported language here.
const DETECTOR_CODES: Record<string, SupportedLanguage> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', nl: 'Dutch',
  sv: 'Swedish', no: 'Norwegian', da: 'Danish', fi: 'Finnish', pl: 'Polish', cs: 'Czech', hu: 'Hungarian',
  ro: 'Romanian', ru: 'Russian', uk: 'Ukrainian', tr: 'Turkish', ar: 'Arabic', vi: 'Vietnamese', ms: 'Indonesian',
};

const SINGLE_LANGUAGE_SCRIPTS: [RegExp, SupportedLanguage][] = [
  [/\p{Script=Hangul}/gu, 'Korean'],
  [/\p{Script=Thai}/gu, 'Thai'],
  [/\p{Script=Hebrew}/gu, 'Hebrew'],
  [/\p{Script=Greek}/gu, 'Greek'],
];
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HAN = /\p{Script=Han}/gu;
// Where a reply quotes the earlier email. Quoted history is someone else's
// wording, often in another language, so it is not evidence.
const QUOTED_HISTORY = /(?:^|\n)\s*(?:On .+wrote:|El .+escribió:|Le .+a écrit\s*:|Am .+schrieb.*:|From:|De:|Von:|-----Original Message-----)[\s\S]*$/i;
// Characters used in written Cantonese but not in standard written Chinese.
const CANTONESE = /[嘅咗唔喺嚟啲佢哋冇乜嘢咁睇嗰噉㗎喎啱]/u;
// Devanagari is shared by Hindi, Marathi and Nepali (the last two are not
// supported), so the script alone proves nothing. Everyday Hindi words decide
// it; words that mark Marathi or Nepali veto it.
const DEVANAGARI = /\p{Script=Devanagari}/gu;
const HINDI_WORDS = new Set(['है', 'हैं', 'नहीं', 'में', 'मैं', 'हूँ', 'हूं', 'मेरा', 'मेरी', 'मेरे', 'मुझे', 'और', 'था', 'थी', 'थे', 'रहा', 'रही', 'रहे', 'आपका', 'आपकी', 'अभी', 'क्यों', 'कैसे', 'हुआ', 'हुई', 'गया', 'गई']);
const OTHER_DEVANAGARI_WORDS = new Set([
  // Marathi
  'आहे', 'आहेत', 'नाही', 'नाहीत', 'मला', 'माझे', 'माझा', 'माझी', 'माझ्या', 'आणि', 'तुमचे', 'झाले', 'झाला', 'येत', 'काय',
  // Nepali
  'छ', 'छन्', 'छैन', 'छु', 'मेरो', 'म', 'र', 'तपाईं', 'तपाईंको', 'भएको', 'आएको', 'गर्न', 'गर्नुहोस्', 'सक्दिन', 'सक्दिनँ', 'अझै', 'भयो', 'हुन्छ',
]);
function isHindi(text: string) {
  const words = text.match(/[\p{Script=Devanagari}\p{M}]+/gu) ?? [];
  const hindi = words.filter(word => HINDI_WORDS.has(word)).length;
  return hindi > 0 && hindi > words.filter(word => OTHER_DEVANAGARI_WORDS.has(word)).length;
}
// A greeting on its own says nothing about what the customer needs, and must
// not outvote a subject line written in another language.
const GREETING_ONLY = new Set(['こんにちは', 'こんばんは', 'おはよう', 'おはようございます', 'はじめまして', '안녕하세요', '안녕', '여보세요',
  'שלום', 'שלוםרב', '你好', '您好', '你們好', '你们好', '早上好', '早晨', 'สวัสดี', 'สวัสดีครับ', 'สวัสดีค่ะ', 'नमस्ते', 'नमस्कार',
  'γεια', 'γειασας', 'γειασου', 'καλημέρα', 'καλησπέρα']);
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

// The browser sends "Subject: …\nBody: …" when both exist. The body is the
// customer's own wording, so it wins whenever it has enough text to judge.
function substantiveText(input: string) {
  const labelled = input.match(/^Subject: ([^\n]*)\nBody: ([\s\S]*)$/);
  const clean = (text: string) => text
    .replace(QUOTED_HISTORY, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, ' ')
    // Identifiers and references (TK-12345, jorge_mx, 99812-AA) are not language.
    // Latin-only, because unspaced scripts put digits inside whole sentences.
    .replace(/[\p{Script=Latin}\d_-]*[\d_][\p{Script=Latin}\d_-]*/gu, ' ');
  if (!labelled) return clean(input);
  const subject = clean(labelled[1]);
  const body = clean(labelled[2]);
  return judgeable(body) ? body : judgeable(subject) ? subject : `${subject} ${body}`;
}

// A name, a greeting or a couple of words is not enough evidence in scripts
// shared by many languages. Other scripts carry more signal per character.
function judgeable(text: string) {
  if (GREETING_ONLY.has(text.replace(/[^\p{L}\p{M}]/gu, '').toLowerCase())) return false;
  const letters = count(text, /\p{L}/gu);
  if (letters - count(text, /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Arabic}]/gu) >= 3) return true;
  const words = text.match(/\p{L}{2,}/gu)?.length ?? 0;
  return letters >= 12 && words >= 3;
}

export function detectLanguageLocal(input: string): SupportedLanguage | 'Unknown' {
  const text = substantiveText(String(input || '').slice(0, 2000));
  if (!judgeable(text)) return 'Unknown';
  const letters = count(text, /\p{L}/gu);
  // Japanese mixes kana with Han characters, so any kana in mostly-CJK text
  // settles it. A kana game title or emoticon inside other text does not.
  const kana = count(text, KANA);
  const cjk = kana + count(text, HAN);
  if (cjk >= 2 && cjk >= letters / 2) {
    if (kana) return 'Japanese';
    return CANTONESE.test(text) ? 'Cantonese' : 'Mandarin Chinese';
  }
  for (const [pattern, language] of SINGLE_LANGUAGE_SCRIPTS) {
    if (count(text, pattern) >= Math.max(3, letters / 2)) return language;
  }
  // Checked after the single-language scripts so a Hindi word inside Greek or
  // Thai text cannot decide; the statistical detector is unreliable here.
  if (count(text, DEVANAGARI) >= Math.max(3, letters / 2)) return isHindi(text) ? 'Hindi' : 'Unknown';
  const result = eld.detect(text);
  return (result.isReliable() && DETECTOR_CODES[result.language]) || 'Unknown';
}
