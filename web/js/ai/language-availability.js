import { getAIStatus } from './client.js';
import { getJwt, getWorkspaceId } from '../core/api-client.js';

// Availability is advisory: agents can still write directly in any language.
export function mountLanguageAvailability(select, hint) {
  if (!select || !hint || !getJwt() || !getWorkspaceId()) return;
  const jwt = getJwt(), workspace = getWorkspaceId();
  let languages = null, pending = false;
  const current = () => select.isConnected && hint.isConnected && jwt === getJwt() && workspace === getWorkspaceId();
  const paint = () => {
    if (!current() || (pending && languages === null)) return;
    for (const option of select.options) {
      if (!option.value) continue;
      const status = languages === null ? 'availability unknown'
        : languages.includes(option.value) ? 'translation available' : 'translation unavailable';
      option.textContent = `${option.value} (${status})`;
    }
    const language = select.value;
    hint.textContent = languages === null
      ? 'Translation availability could not be checked. Reopen the language menu to try again.'
      : !language ? 'Languages marked available support translation without AI credits.'
      : languages.includes(language) ? `${language} supports translation without AI credits.`
      : `Translation is unavailable for ${language}. You can still write in ${language}. Ask a Platform Admin about supported languages.`;
  };
  const refresh = async () => {
    if (pending || !current()) return;
    pending = true;
    try {
      const status = await getAIStatus();
      // An empty list also represents a service outage, not missing packages.
      languages = Array.isArray(status?.builtin_translation) && status.builtin_translation.length
        && status.builtin_translation.every(language => typeof language === 'string' && language.trim())
        ? status.builtin_translation : null;
    } catch {
      languages = null;
    } finally {
      pending = false;
      paint();
    }
  };
  select.addEventListener('change', paint);
  select.addEventListener('focus', refresh);
  select.addEventListener('pointerdown', refresh);
  select.addEventListener('keydown', event => {
    if (['Enter', ' ', 'F4'].includes(event.key) || (event.altKey && event.key === 'ArrowDown')) void refresh();
  });
  select.closest('details')?.addEventListener('toggle', event => {
    if (event.target.open) void refresh();
  });
  hint.textContent = 'Checking translation availability…';
  void refresh();
}
