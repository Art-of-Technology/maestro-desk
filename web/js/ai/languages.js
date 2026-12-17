export const TRANSLATOR_LANGS = [
  'English','Spanish','French','German','Italian','Portuguese','Dutch','Swedish','Norwegian','Danish','Finnish','Polish','Czech','Hungarian','Romanian','Greek','Russian','Ukrainian','Turkish','Arabic','Hebrew','Hindi','Japanese','Mandarin Chinese','Cantonese','Korean','Thai','Vietnamese','Indonesian',
];

// The structured fields the server needs to translate on the built-in service
// (no AI credit). `engine: 'ai'` asks for the AI provider on purpose.
export function translationFields(target, { source, engine } = {}) {
  return {
    ...(TRANSLATOR_LANGS.includes(target) ? { targetLanguage: target } : {}),
    ...(TRANSLATOR_LANGS.includes(source) ? { sourceLanguage: source } : {}),
    ...(engine === 'ai' ? { engine: 'ai' } : {}),
  };
}
