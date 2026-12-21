// Preview of a translated reply before it is sent. The built-in translation
// is good but not perfect, and the agent often cannot read the customer's
// language, so the preview also shows the reply translated BACK into the
// language it was written in. A dropped amount or a wrong greeting shows up
// there. Each agent can switch the preview off (and back on in Settings); a
// translation that failed a safety check is always shown.
//
// It draws its own layer instead of using showModal: a send can start from
// inside another window (the closure reason when sending and closing), and
// that window must still be there when the agent chooses Send or goes back.

import { SESSION } from '../core/state.js';
import { can } from '../core/permissions.js';
import { registerActions } from '../core/event-delegation.js';

// One choice per agent: another person signing in on this browser keeps the preview.
const key = () => 'reply_translation_preview:' + (SESSION?.userId || '');
export const replyPreviewEnabled = () => { try { return !SESSION?.userId || localStorage.getItem(key()) !== 'off'; } catch { return true; } };
export function setReplyPreviewEnabled(on) {
  if (!SESSION?.userId) return;
  try { on ? localStorage.removeItem(key()) : localStorage.setItem(key(), 'off'); } catch { /* storage blocked: the preview stays on */ }
}

let open = null; // { finish, improve, send, back, check }

/** Closes an open preview without sending (sign-out, workspace switch). */
export function closeReplyPreview() { open?.finish(null); }

const BLOCKS = 'p,div,li,ul,ol,tr,table,blockquote,h1,h2,h3,h4,h5,h6,pre,section,article';

/** The text of a result as the customer will read it: a formatted reply keeps its paragraph and line breaks. */
export function previewText(result) {
  if (!result?.translationHtml || typeof document.createElement !== 'function') return result?.translation || '';
  const template = document.createElement('template');
  template.innerHTML = result.translationHtml;
  if (!template.content?.querySelectorAll) return result.translation || '';
  template.content.querySelectorAll('style,script,noscript').forEach(node => node.remove());
  template.content.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
  template.content.querySelectorAll(BLOCKS).forEach(node => { node.before('\n'); node.after('\n'); });
  return template.content.textContent.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Shows the preview and resolves with the result to send, or null when the
 * agent goes back to the draft. `result` is what prepareCustomerReply gave;
 * `improve()` returns a new result translated by the AI provider into the
 * same language; `translateBack(text, from)` returns { translation } or
 * { error }.
 */
export function confirmTranslatedReply(result, { improve, translateBack, writtenLanguage, subjectWrittenLanguage, freeCheck = !!result?.builtIn }) {
  if (!result?.translatedTo) return Promise.resolve(result);
  // A translation that failed a safety check is shown whatever the preference says.
  if (!replyPreviewEnabled() && !result.flagged) return Promise.resolve(result);
  open?.finish(null);
  return new Promise(resolve => {
    // Automatically check supported pairs; other pairs can be tried manually.
    // Translate-back never falls back to paid AI.
    let current = result, busy = false, round = 0, back = { state: freeCheck ? 'loading' : 'ask' }, notice = '';
    const returnFocus = document.activeElement;
    const layer = document.createElement('div');
    layer.className = 'modal-bg reply-preview-layer';
    // While the preview is open no key reaches the app behind it (search,
    // quick switcher, other shortcuts), wherever the focus is.
    const onKey = event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); finish(null); return; }
      if (event.key !== 'Tab') return;
      const stops = [...layer.querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex="0"]')];
      const first = stops[0], last = stops.at(-1);
      if (!first) return;
      const inside = stops.includes(document.activeElement);
      if (event.shiftKey && (!inside || document.activeElement === first)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (!inside || document.activeElement === last)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    document.body.append(layer);
    function finish(value) {
      if (!open || open.finish !== finish) return;
      open = null;
      document.removeEventListener('keydown', onKey, true);
      layer.remove();
      if (returnFocus?.isConnected) returnFocus.focus?.();
      resolve(value);
    }
    const esc = text => window.escHtml(String(text ?? ''));
    function paint() {
      // Repainting must not undo what the agent already did in the window.
      const skip = !!document.getElementById('reply-preview-skip')?.checked;
      const focusAction = layer.contains?.(document.activeElement) ? document.activeElement?.dataset?.action : null;
      const skipFocused = document.activeElement?.id === 'reply-preview-skip';
      const canImprove = can('tools.ai') && current.builtIn;
      const backHtml = back.state === 'done' ? esc(back.text)
        : back.state === 'loading' ? '<em>Translating back…</em>'
        : back.state === 'ask' ? `<button type="button" class="btn btn-sm" data-action="replyPreview.check" ${can('tools.ai') ? '' : 'disabled'}>Translate back to check</button> <span class="reply-preview-hint">Uses built-in translation without AI credit.</span>`
        : '<em>Could not translate it back. You can still send, or go back to your draft.</em>';
      layer.innerHTML = `
        <div class="modal modal-lg" id="reply-preview" role="dialog" aria-modal="true" aria-labelledby="reply-preview-title" tabindex="-1">
        <div class="modal-head">
          <div class="modal-title" id="reply-preview-title">Check the translated reply</div>
          <button type="button" class="modal-close" data-action="replyPreview.back" aria-label="Back to draft">×</button>
        </div>
        <div class="modal-body">
          <div class="form-label">The customer will receive this (${esc(current.translatedTo)})</div>
          ${current.subjectTranslation ? `<div class="form-label">Subject</div><div class="reply-preview-text" id="reply-preview-subject">${esc(current.subjectTranslation.text)}</div><div class="form-label">Message</div>` : ''}
          <div class="reply-preview-text" tabindex="0">${esc(previewText(current))}</div>
          ${current.flagged ? '<p class="reply-preview-warning" role="alert">Check amounts, names and links: part of this translation did not pass an automatic check.</p>' : ''}
          <div class="form-label" style="margin-top:14px">${subjectWrittenLanguage && subjectWrittenLanguage !== writtenLanguage ? 'Translated back for checking' : `Translated back into ${esc(writtenLanguage || 'your language')}, so you can check the meaning`}</div>
          <div class="reply-preview-text reply-preview-back" id="reply-preview-back" role="status">${backHtml}</div>
          ${back.state === 'done' && back.flagged ? '<p class="reply-preview-warning" role="alert">The translate-back itself did not pass an automatic check, so compare amounts, names and links with care.</p>' : ''}
          <p class="reply-preview-warning" id="reply-preview-notice" role="alert" ${notice ? '' : 'hidden'}>${esc(notice)}</p>
          <p class="reply-preview-hint">${current.builtIn ? 'Translated by Respovia. No AI credit is used.' : 'Translated with AI.'} Going back keeps your draft.</p>
          ${current.flagged ? '' : '<label class="reply-preview-skip"><input type="checkbox" id="reply-preview-skip"> Don’t show this again. You can switch it back on in Settings.</label>'}
          <div class="reply-preview-actions">
            <button type="button" class="btn" data-action="replyPreview.back">Back to draft</button>
            ${canImprove ? `<button type="button" class="btn" data-action="replyPreview.improve" ${busy ? 'disabled' : ''}>${busy ? 'Improving…' : 'Improve with AI'}</button>` : ''}
            <button type="button" class="btn btn-solid" data-action="replyPreview.send" ${busy ? 'disabled' : ''}>Send</button>
          </div>
        </div>
        </div>`;
      const box = document.getElementById('reply-preview-skip');
      if (box && skip) box.checked = true;
      const target = skipFocused ? box : focusAction ? layer.querySelector?.(`[data-action="${focusAction}"]:not([disabled])`) : null;
      (target || document.getElementById('reply-preview'))?.focus?.();
    }
    async function check() {
      const mine = ++round, checked = current;
      back = { state: 'loading' }; paint();
      let answer;
      try { answer = await translateBack(previewText(checked), checked.translatedTo); }
      catch { answer = { error: true }; }
      if (mine !== round || !open || open.finish !== finish) return;
      back = answer?.translation ? { state: 'done', text: answer.translation, flagged: !!answer.flagged } : { state: 'failed' };
      paint();
    }
    open = {
      finish,
      check() { if (!busy && back.state !== 'loading') void check(); },
      send() {
        if (busy) return;
        if (document.getElementById('reply-preview-skip')?.checked) setReplyPreviewEnabled(false);
        finish(current);
      },
      back() { finish(null); },
      async improve() {
        if (busy) return;
        busy = true; notice = ''; paint();
        let better, failure = '';
        try {
          better = await improve();
          // Only a translation into the language already on screen may replace it.
          if (!better?.translation?.trim() || better.translatedTo !== current.translatedTo) throw new Error('Could not improve the translation.');
        } catch (error) { failure = error?.message || 'Could not improve the translation.'; }
        if (!open || open.finish !== finish) return;
        busy = false;
        if (failure) { notice = failure + ' The translation above is unchanged.'; paint(); return; }
        current = better;
        // Recheck known supported pairs; drop any result for the old text.
        if (freeCheck) void check();
        else { ++round; back = { state: 'ask' }; paint(); }
      },
    };
    if (freeCheck) void check(); else paint();
  });
}

registerActions({
  'replyPreview.send': () => open?.send(),
  'replyPreview.back': () => open?.back(),
  'replyPreview.improve': () => open?.improve(),
  'replyPreview.check': () => open?.check(),
});
