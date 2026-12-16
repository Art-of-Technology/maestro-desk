// Preview of a translated reply before it is sent. The built-in translation
// is good but not perfect, and the agent often cannot read the customer's
// language, so the preview also shows the reply translated BACK into the
// language it was written in. A dropped amount or a wrong greeting shows up
// there. Each agent can switch the preview off (and back on in Settings).
//
// It draws its own layer instead of using showModal: a send can start from
// inside another window (the closure reason when sending and closing), and
// that window must still be there when the agent chooses Send or goes back.

import { can } from '../core/permissions.js';
import { registerActions } from '../core/event-delegation.js';

const KEY = 'reply_translation_preview';
export const replyPreviewEnabled = () => { try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; } };
export function setReplyPreviewEnabled(on) { try { on ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, 'off'); } catch { /* storage blocked: the preview stays on */ } }

let open = null; // { finish, improve, send }

/**
 * Shows the preview and resolves with the result to send, or null when the
 * agent goes back to the draft. `result` is what prepareCustomerReply gave;
 * `improve()` returns a new result translated by the AI provider;
 * `translateBack(text, from)` returns { translation } or { error }.
 */
export function confirmTranslatedReply(result, { improve, translateBack, writtenLanguage }) {
  if (!result?.translatedTo || !replyPreviewEnabled()) return Promise.resolve(result);
  open?.finish(null);
  return new Promise(resolve => {
    let current = result, busy = false, round = 0;
    const returnFocus = document.activeElement;
    const layer = document.createElement('div');
    layer.className = 'modal-bg reply-preview-layer';
    const onKey = event => {
      if (event.key === 'Tab') {
        // Keep keyboard focus inside the preview while it is open.
        const stops = [...layer.querySelectorAll('button, input, [tabindex="0"]')];
        const first = stops[0], last = stops.at(-1);
        if (!first) return;
        if (event.shiftKey && (document.activeElement === first || !stops.includes(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      finish(null);
    };
    layer.addEventListener('keydown', onKey);
    document.body.append(layer);
    function finish(value) {
      if (!open || open.finish !== finish) return;
      open = null;
      layer.remove();
      if (returnFocus?.isConnected) returnFocus.focus?.();
      resolve(value);
    }
    const esc = text => window.escHtml(String(text ?? ''));
    function paint(backHtml) {
      const canImprove = can('tools.ai') && current.builtIn;
      layer.innerHTML = `
        <div class="modal modal-lg" id="reply-preview" role="dialog" aria-modal="true" aria-labelledby="reply-preview-title" tabindex="-1">
        <div class="modal-head">
          <div class="modal-title" id="reply-preview-title">Check the translated reply</div>
          <button type="button" class="modal-close" data-action="replyPreview.back" aria-label="Back to draft">×</button>
        </div>
        <div class="modal-body">
          <div class="form-label">The customer will receive this (${esc(current.translatedTo)})</div>
          <div class="reply-preview-text" lang="" tabindex="0">${esc(current.translation)}</div>
          ${current.flagged ? '<p class="reply-preview-warning" role="alert">Check amounts and names: part of this translation did not pass an automatic check.</p>' : ''}
          <div class="form-label" style="margin-top:14px">Translated back into ${esc(writtenLanguage || 'your language')}, so you can check the meaning</div>
          <div class="reply-preview-text reply-preview-back" id="reply-preview-back" role="status">${backHtml}</div>
          <p class="reply-preview-hint">${current.builtIn ? 'Translated by Respovia. No AI credit is used.' : 'Translated with AI.'} Going back keeps your draft.</p>
          <label class="reply-preview-skip"><input type="checkbox" id="reply-preview-skip"> Don’t show this again. You can switch it back on in Settings.</label>
          <div class="reply-preview-actions">
            <button type="button" class="btn" data-action="replyPreview.back">Back to draft</button>
            ${canImprove ? '<button type="button" class="btn" data-action="replyPreview.improve">Improve with AI</button>' : ''}
            <button type="button" class="btn btn-solid" data-action="replyPreview.send">Send</button>
          </div>
        </div>
        </div>`;
      document.getElementById('reply-preview')?.focus?.();
    }
    async function check() {
      const mine = ++round;
      paint('<em>Translating back…</em>');
      let back;
      try { back = await translateBack(current.translation, current.translatedTo); }
      catch { back = { error: true }; }
      if (mine !== round || !open || open.finish !== finish) return;
      const target = document.getElementById('reply-preview-back');
      if (!target) return;
      if (back?.translation) target.textContent = back.translation;
      else target.innerHTML = '<em>Could not translate it back. You can still send, or go back to your draft.</em>';
    }
    open = {
      finish,
      send() {
        if (busy) return;
        if (document.getElementById('reply-preview-skip')?.checked) setReplyPreviewEnabled(false);
        finish(current);
      },
      back() { finish(null); },
      async improve() {
        if (busy) return;
        busy = true; round++;
        const target = document.getElementById('reply-preview-back');
        if (target) target.innerHTML = '<em>Improving with AI…</em>';
        try {
          const better = await improve();
          if (!open || open.finish !== finish) return;
          current = better;
          busy = false;
          void check();
        } catch (error) {
          if (!open || open.finish !== finish) return;
          busy = false;
          const now = document.getElementById('reply-preview-back');
          if (now) { now.textContent = error?.message || 'Could not improve the translation. The version above is unchanged.'; now.setAttribute('role', 'alert'); }
        }
      },
    };
    void check();
  });
}

registerActions({
  'replyPreview.send': () => open?.send(),
  'replyPreview.back': () => open?.back(),
  'replyPreview.improve': () => open?.improve(),
});
