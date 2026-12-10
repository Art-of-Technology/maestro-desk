import { apiGet } from '../core/api-client.js';
import { showModal, closeModal } from '../core/modal.js';

export async function checkSendConnection() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const probe = async path => {
    try {
      return { body: await apiGet(path, { auth: false, workspace: false, signal: controller.signal }) };
    } catch (error) { return { error }; }
  };
  try {
    const [api, database] = await Promise.all([
      probe('/api/v1/health'), probe('/api/v1/health/ready'),
    ]);
    return {
      api: api.body?.ok === true ? 'API: responding.'
        : 'API: could not confirm a connection. Check your internet connection or ask your administrator to check Respovia.',
      database: database.body?.ok === true && database.body?.db === 'postgres' ? 'Database: responding.'
        : database.error?.status === 503 && database.error?.body?.error === 'database unavailable'
          ? 'Database: unavailable. Ask your administrator to check Respovia’s database.'
          : 'Database: could not check its status. Try the connection check again shortly.',
    };
  } finally { clearTimeout(timer); }
}

export function showSendConnectionError({ beforeSend = false } = {}) {
  const previousFocus = document.activeElement;
  let busy = false;
  const title = beforeSend ? 'Reply not sent' : 'Sending could not be confirmed';
  showModal(title, `
    <div style="display:grid;gap:12px">
    <p>${beforeSend
      ? 'The connection failed while preparing your reply. Your reply was not sent and your draft has been kept.'
      : 'Respovia could not confirm the send because the connection failed. Check the ticket history before sending again to avoid a duplicate.'}</p>
    <p>This check tests the API and database connection. It does not confirm message delivery.</p>
    <div id="send-connection-result" role="status" aria-live="polite" aria-atomic="true" style="display:grid;gap:8px"></div>
    </div>`, async () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    button.textContent = 'Checking…';
    result.textContent = 'Checking the API and database…';
    const status = await checkSendConnection();
    // A closed or replaced dialog must never receive an old check's result.
    if (!result.isConnected) return;
    result.replaceChildren(...[status.api, status.database].map(text => {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      return paragraph;
    }));
    busy = false;
    button.disabled = false;
    button.textContent = 'Check connection';
  }, 'Check connection');
  const result = document.getElementById('send-connection-result');
  const modal = result.closest('.modal');
  const button = modal.querySelector('[data-action="modal.confirm"]');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', title);
  modal.querySelector('.modal-close').outerHTML = '<button type="button" class="modal-close" data-action="modal.close" aria-label="Close dialog" style="border:0;background:transparent;min-width:44px;min-height:44px">×</button>';
  modal.querySelector('.modal-foot [data-action="modal.close"]').textContent = 'Close';
  modal.querySelectorAll('button').forEach(control => { control.style.minHeight = '44px'; });
  const restoreFocus = () => { if (previousFocus?.isConnected) previousFocus.focus(); };
  modal.parentElement.addEventListener('click', event => {
    if (event.target.closest('[data-action]')?.dataset.action === 'modal.close') restoreFocus();
  });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeModal(); restoreFocus(); }
    if (event.key !== 'Tab') return;
    const buttons = [...modal.querySelectorAll('button:not(:disabled)')];
    const first = buttons[0], last = buttons.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!buttons.includes(document.activeElement) || (!event.shiftKey && document.activeElement === last)) {
      event.preventDefault(); first.focus();
    }
  });
  button.focus();
}
