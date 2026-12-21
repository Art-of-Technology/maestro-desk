import sanitizeHtml from 'sanitize-html';
import { getDb } from './db.js';
import { escapeHtml, htmlToText } from './html-text.js';
import { sanitizeEmailHtml } from './email-html.js';
import { builtinTranslate, BUILT_IN_TRANSLATE_MODEL } from './builtin-translate.js';

type Translate = (text: string[], language: string) => Promise<string[]>;

// Translate text nodes only. The model never receives or rewrites logo/link attributes.
export async function translateEmailParts(parts: string[], language: string, request: Translate) {
  const texts: string[] = [];
  const options = { allowedTags: false as const, allowedAttributes: false as const, allowVulnerableTags: true };
  const clean = parts.map(part => sanitizeEmailHtml(part).html);
  for (const part of clean) sanitizeHtml(part, { ...options, textFilter: text => {
    if (htmlToText(text).trim()) texts.push(htmlToText(text));
    return text;
  } });
  const translated: string[] = [];
  let batch: string[] = [], length = 0;
  const flush = async () => {
    if (!batch.length) return;
    const result = await request(batch, language);
    if (!Array.isArray(result) || result.length !== batch.length || result.some(t => typeof t !== 'string' || !t.trim())) {
      throw new Error('Incomplete email translation');
    }
    translated.push(...result); batch = []; length = 0;
  };
  for (const text of texts) {
    if (text.length > 4000) throw new Error('Email text block is too long to translate');
    if (batch.length && (length + text.length > 4000 || batch.length >= 40)) await flush();
    batch.push(text); length += text.length;
  }
  await flush();
  let index = 0;
  return clean.map(part => sanitizeHtml(part, { ...options, textFilter: text => htmlToText(text).trim()
    ? text.match(/^\s*/)![0] + escapeHtml(translated[index++].trim()) + text.match(/\s*$/)![0] : text }));
}

export function emailTranslator(workspaceId: string, userId: string, language: string) {
  return (parts: string[]) => translateEmailParts(parts, language, async (texts, target) => {
    const sql = getDb();
    const begun = Date.now();
    const [workspace] = await sql`select name from workspaces where id=${workspaceId}`;
    const built = await builtinTranslate.translate(texts, target, undefined, [String(workspace?.name || '')]);
    // These wrapper parts (and legacy unpreviewed subjects) have no preview, so a result
    // that failed a safety check (a lost number, link or brand name) is not
    // used. Keep the draft instead of falling back to paid AI.
    if (built && !built.flagged) {
      await sql`insert into ai_usage_log(workspace_id,user_id,action,model,duration_ms)
        values (${workspaceId},${userId},'translate',${BUILT_IN_TRANSLATE_MODEL},${Date.now()-begun})`;
      return built.texts;
    }
    throw new Error('Built-in email translation unavailable or failed safety checks');
  });
}
