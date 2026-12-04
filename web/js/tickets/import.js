import { apiGet, apiPost, getJwt, getWorkspaceId } from '../core/api-client.js';
import { showModal, closeModal } from '../core/modal.js';
import { downloadCSV } from '../core/csv.js';
import { can } from '../core/permissions.js';
import { formatRoute } from '../core/route-location.js';
import { registerActions } from '../core/event-delegation.js';
import { parseTicketCSV, ticketImportColumns } from './import-csv.js';
import { invalidateWorkQueue } from './work-queue.js';

export function showTicketImport() {
  if (!can('tickets.create') || !can('customers.view') || !can('customers.edit')) return;
  const workspace = getWorkspaceId(), token = getJwt(), previousFocus = document.activeElement;
  let input = null, busy = false, previewed = false, finished = false;
  showModal('Import tickets from CSV', `
    <div class="ticket-import">
      <p>Create up to 100 open tickets in the current workspace. No customer emails will be sent.</p>
      <button type="button" class="btn" data-action="ticketImport.template">Download CSV template</button>
      <p>Email and subject are required. Use existing categories and tags; separate tags with semicolons. Notes stay internal. A Cipiti chat ID prevents the same chat being imported again.</p>
      <label class="form-label" for="ticket-import-inbox">Sending inbox</label>
      <select id="ticket-import-inbox" class="form-input" disabled><option value="">Loading inboxes…</option></select>
      <label class="form-label" for="ticket-import-file">CSV file (up to 1 MB)</label>
      <input id="ticket-import-file" class="form-input" type="file" accept=".csv,text/csv"/>
      <p id="ticket-import-status" role="status" aria-live="polite"></p>
      <div id="ticket-import-preview" class="ticket-import-preview"></div>
    </div>`, async () => {
    if (busy || !current()) return;
    if (finished) { close(); return; }
    busy = true; sync(); message.focus();
    try {
      if (!input) {
        const file = fileInput.files[0];
        if (!file) throw Error('Choose a CSV file.');
        if (file.size > 1024 * 1024) throw Error('Use a CSV smaller than 1 MB.');
        if (!inbox.value) throw Error('Choose a sending inbox.');
        input = { channel_id: inbox.value, rows: parseTicketCSV(await file.text()) };
        if (!current()) return;
      }
      message.textContent = previewed ? 'Creating tickets. You can safely retry this file if the connection is lost.' : 'Checking rows…';
      const response = await apiPost(`/api/v1/ticket-imports/${previewed ? 'create' : 'preview'}`, input, { signal: AbortSignal.timeout(60000) });
      if (!current()) return;
      renderRows(response.rows);
      if (previewed) {
        finished = true; invalidateWorkQueue();
        message.textContent = `${response.created} ${response.created === 1 ? 'ticket' : 'tickets'} created. ${response.rows.filter(row => row.status === 'duplicate').length} duplicate rows skipped. No customer emails were sent.`;
      } else {
        const invalid = response.rows.filter(row => row.status === 'invalid').length;
        const ready = response.rows.filter(row => row.status === 'ready').length;
        previewed = !invalid && ready > 0;
        message.textContent = invalid ? `${invalid} rows need correction. Fix the CSV and select it again.`
          : ready ? `${ready} ${ready === 1 ? 'ticket' : 'tickets'} ready to create. Review the rows, then choose Create tickets.`
            : 'All rows were already imported or repeat another row. Nothing will be created.';
      }
    } catch (error) {
      if (!current()) return;
      if (error.body?.rows) renderRows(error.body.rows);
      const issues = error.body?.issues?.map(issue => `${issue.row ? `Row ${issue.row}: ` : ''}${issue.field}: ${issue.message}`).join(' ');
      message.textContent = issues || (previewed && (error.status === 0 || error.status >= 500)
        ? 'The import could not be confirmed. Retry Create tickets with this file; completed rows will be skipped.' : error.message);
      if (error.status >= 400 && error.status < 500) previewed = false;
    } finally { if (current()) { busy = false; sync(); } }
  }, 'Preview tickets', true);
  const message = document.getElementById('ticket-import-status');
  message.tabIndex = -1;
  const modal = message.closest('.modal'), fileInput = document.getElementById('ticket-import-file');
  const inbox = document.getElementById('ticket-import-inbox');
  const button = modal.querySelector('[data-action="modal.confirm"]');
  const current = () => message.isConnected && workspace === getWorkspaceId() && token === getJwt();
  const close = () => { window.removeEventListener('respovia:auth-scope-changed', scopeChanged); closeModal(); if (previousFocus?.isConnected) previousFocus.focus(); };
  const sync = () => {
    button.disabled = busy;
    button.textContent = busy ? 'Working…' : finished ? 'Done' : previewed ? 'Create tickets' : 'Preview tickets';
    fileInput.disabled = busy || finished; inbox.disabled = busy || finished || inbox.options.length < 2;
    if (!busy && document.activeElement === message) button.focus();
  };
  const reset = () => { input = null; previewed = false; message.textContent = ''; document.getElementById('ticket-import-preview').replaceChildren(); sync(); };
  fileInput.addEventListener('change', reset); inbox.addEventListener('change', reset);
  const renderRows = rows => {
    const esc = window.escHtml;
    document.getElementById('ticket-import-preview').innerHTML = `<table><caption>Import preview and results</caption>
      <thead><tr><th>Row</th><th>Email / subject</th><th>Category / tags</th><th>Result</th></tr></thead>
      <tbody>${rows.map(row => {
        const source = input.rows[row.index];
        const result = row.ticket ? `<a href="${window.escAttr(formatRoute({ workspaceId: workspace, page: 'tickets', entityId: row.ticket.id }))}">${esc(row.ticket.display_id)}</a>` : '';
        return `<tr><td>${row.index + 1}</td><td>${esc(source.email)}<br>${esc(source.subject)}</td>
          <td>${esc(source.category || 'No category')}<br>${esc(source.tags.join(', '))}${source.internal_note ? `<details><summary>Internal note</summary><p style="white-space:pre-wrap">${esc(source.internal_note)}</p></details>` : ''}</td>
          <td>${esc(row.status)} ${result}${row.customer ? `<br>${esc(row.customer)} customer` : ''}${row.errors?.length ? `<br>${esc(row.errors.join(' '))}` : ''}</td></tr>`;
      }).join('')}</tbody></table>`;
  };
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', 'Import tickets from CSV');
  modal.querySelector('.modal-close').outerHTML = '<button type="button" class="modal-close" data-action="modal.close" aria-label="Close import" style="border:0;background:transparent;min-width:44px;min-height:44px">×</button>';
  modal.querySelector('.modal-foot [data-action="modal.close"]').textContent = 'Close';
  modal.querySelectorAll('button').forEach(control => { control.style.minHeight = '44px'; });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (event.key !== 'Tab') return;
    const controls = [...modal.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href],summary')];
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  modal.parentElement.addEventListener('click', event => {
    if (event.target.closest('[data-action]')?.dataset.action === 'modal.close' || event.target.closest('a[href]')) close();
  });
  modal.querySelector('[data-action="ticketImport.template"]').focus();
  const scopeChanged = () => { if (message.isConnected && !current()) closeModal(); window.removeEventListener('respovia:auth-scope-changed', scopeChanged); };
  window.addEventListener('respovia:auth-scope-changed', scopeChanged, { once: true });
  apiGet('/api/v1/channels/sending-inboxes').then(({ inboxes }) => {
    if (!current()) return;
    inbox.innerHTML = '<option value="">Choose an inbox…</option>' + inboxes.map(row => `<option value="${window.escAttr(row.id)}">${window.escHtml(row.name)} — ${window.escHtml(row.address)}</option>`).join('');
    if (inboxes.length === 1) inbox.value = inboxes[0].id;
    if (!inboxes.length) message.textContent = 'No verified sending inbox is available. Ask an administrator to configure one.';
    sync();
  }).catch(error => { if (current()) message.textContent = error.message; });
}

registerActions({ 'ticketImport.template': () => downloadCSV(ticketImportColumns, [], 'respovia-ticket-import.csv') });
