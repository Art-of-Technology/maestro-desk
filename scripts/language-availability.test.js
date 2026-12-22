import { beforeEach, expect, mock, test } from 'bun:test';

let jwt = 'agent', workspace = 'brand', response, fail, release, calls;
mock.module('../web/js/core/api-client.js', () => ({ getJwt: () => jwt, getWorkspaceId: () => workspace }));
mock.module('../web/js/ai/client.js', () => ({ getAIStatus: async () => {
  calls++;
  if (release) await new Promise(resolve => { release = resolve; });
  if (fail) throw Error('Offline');
  return response;
} }));
const { mountLanguageAvailability } = await import('../web/js/ai/language-availability.js');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function fixture() {
  const select = Object.assign(new EventTarget(), {
    isConnected: true, value: 'Spanish', closest: () => null,
    options: ['', 'English', 'Spanish', 'German'].map(value => ({ value, textContent: value || 'As written', disabled: false })),
  });
  const hint = { isConnected: true, textContent: '' };
  mountLanguageAvailability(select, hint);
  return { select, hint };
}
beforeEach(() => { jwt = 'agent'; workspace = 'brand'; response = { builtin_translation: ['English', 'Spanish'] }; fail = false; release = null; calls = 0; });

test('labels availability without changing option values, selection or manual choices', async () => {
  const { select, hint } = fixture(); await tick();
  expect(select.options.map(o => o.textContent)).toEqual(['As written', 'English (translation available)', 'Spanish (translation available)', 'German (translation unavailable)']);
  expect(select.options.map(o => o.value)).toEqual(['', 'English', 'Spanish', 'German']);
  expect(select.value).toBe('Spanish');
  expect(select.options.every(o => !o.disabled)).toBe(true);
  expect(hint.textContent).toContain('without AI credits');
  select.value = 'German'; select.dispatchEvent(new Event('change'));
  expect(hint.textContent).toContain('You can still write in German');
});

test('reopening refreshes newly installed languages and deduplicates concurrent requests', async () => {
  const { select } = fixture(); await tick();
  response.builtin_translation.push('German'); release = true;
  select.dispatchEvent(new Event('pointerdown')); select.dispatchEvent(new Event('focus'));
  expect(calls).toBe(2); release(); await tick();
  expect(select.options[3].textContent).toBe('German (translation available)');
});

test('changing language during initial loading does not announce a failure', async () => {
  release = true;
  const { select, hint } = fixture();
  select.value = 'German'; select.dispatchEvent(new Event('change'));
  expect(hint.textContent).toBe('Checking translation availability…');
  release(); await tick();
  expect(hint.textContent).toContain('You can still write in German');
});

test('empty, malformed and failed responses mean unknown, clearing stale availability', async () => {
  const { select, hint } = fixture(); await tick();
  for (const value of [[], null, [null], [''], ['   ']]) {
    response = { builtin_translation: value };
    select.dispatchEvent(new Event('focus')); await tick();
    expect(select.options[1].textContent).toContain('availability unknown');
    expect(hint.textContent).toContain('could not be checked');
  }
  fail = true; select.dispatchEvent(new Event('focus')); await tick();
  expect(select.options[3].textContent).toContain('availability unknown');
});

test('late results cannot update a detached picker or a different account or brand', async () => {
  for (const change of [s => { s.isConnected = false; }, () => { jwt = 'other'; }, () => { workspace = 'other'; }]) {
    jwt = 'agent'; workspace = 'brand'; release = true;
    const { select, hint } = fixture(); change(select); release(); await tick();
    expect(select.options[1].textContent).toBe('English');
    expect(hint.textContent).toBe('Checking translation availability…');
  }
});

test('signed-out and absent controls do not request status', () => {
  jwt = null; fixture(); mountLanguageAvailability(null, null);
  expect(calls).toBe(0);
});
