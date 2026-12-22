import { apiGet, apiPost, getJwt, getWorkspaceId } from '../core/api-client.js';
import { isPlatformAdmin } from '../core/auth-client.js';
import { registerActions } from '../core/event-delegation.js';

const url = '/api/v1/god/translation-languages';
const labels = { available: 'Available to install', installed: 'Installed', downloading: 'Downloading…',
  checking: 'Checking both directions…', installing: 'Finishing installation…', failed: 'Installation failed' };
let timer;
const pending = new WeakSet();

export function settingsTranslationLanguages() {
  clearTimeout(timer);
  if (!isPlatformAdmin()) return '<div class="settings-section">Only a Platform Admin can manage translation languages.</div>';
  setTimeout(() => refreshLanguages(), 0);
  return `<section class="settings-section" id="translation-language-settings">
    <h2 class="settings-h">Translation languages</h2>
    <p style="margin-bottom:12px">Install a language for all Respovia workspaces. Translations run on our server without AI credit.</p>
    <p style="margin-bottom:12px">Each package includes translation to and from English. Other installed languages translate through English. Only compatible packages are listed.</p>
    <p style="margin-bottom:12px">Installation may take several minutes and uses server storage. Existing languages remain available. New languages become available within 30 seconds of installation.</p>
    <button type="button" class="btn btn-sm" style="min-height:44px" data-action="translationLanguages.refresh">Refresh languages</button>
    <p id="translation-language-status" role="status" aria-live="polite">Loading languages…</p>
    <div id="translation-language-list"></div>
  </section>`;
}

function renderList(host, data) {
  const esc = window.escHtml, attr = window.escAttr;
  host.querySelector('#translation-language-list').innerHTML = data.languages.map(language => `
    <div class="settings-row" style="flex-wrap:wrap;gap:12px">
      <div><strong>${esc(language.name)}</strong>
        <div>${esc(labels[language.status] || language.status)}${language.bytes && language.status !== 'installed' ? ` · ${Math.ceil(language.bytes / 1024 / 1024)} MB download` : ''}</div>
        ${language.message ? `<div>${esc(language.message)}</div>` : ''}
      </div>
      ${['available', 'failed'].includes(language.status) ? `<button type="button" class="btn btn-sm" style="min-height:44px" data-action="translationLanguages.install" data-code="${attr(language.code)}" aria-label="${attr((language.status === 'failed' ? 'Retry installation: ' : 'Install language: ') + language.name)}" ${data.active ? 'disabled' : ''}>${language.status === 'failed' ? 'Retry installation' : 'Install language'}</button>` : ''}
    </div>`).join('');
  host.querySelector('#translation-language-status').textContent = data.active ? 'Installation is running. You can leave this page and return later.' : 'Languages are up to date.';
}

async function refreshLanguages(code) {
  const host = document.getElementById('translation-language-settings');
  if (!host || !isPlatformAdmin() || pending.has(host)) return;
  clearTimeout(timer);
  const jwt = getJwt(), workspace = getWorkspaceId();
  const current = () => host.isConnected && jwt === getJwt() && workspace === getWorkspaceId() && isPlatformAdmin();
  pending.add(host);
  host.querySelectorAll('button').forEach(button => { button.disabled = true; });
  let data;
  try {
    data = code ? await apiPost(url + '/install', { code }) : await apiGet(url);
    if (!current()) return;
    renderList(host, data);
  } catch (error) {
    if (current()) host.querySelector('#translation-language-status').textContent = error?.message || 'Languages could not be loaded. Choose Refresh languages to try again.';
  } finally {
    pending.delete(host);
    if (current()) {
      host.querySelector('[data-action="translationLanguages.refresh"]').disabled = false;
      // After an uncertain install response, refresh instead of offering a duplicate install.
      if (data?.active || code) timer = setTimeout(() => refreshLanguages(), 3000);
    }
  }
}

registerActions({
  'translationLanguages.refresh': () => refreshLanguages(),
  'translationLanguages.install': ds => refreshLanguages(ds.code),
});
