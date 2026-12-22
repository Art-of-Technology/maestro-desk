// Fixture API; no installation or customer message is sent to a real service.
export default async (page, screenshots) => {
  const p = await page.context().newPage();
  let admin = true, state = 'available', posts = 0, outage = false;
  await p.route('**/api/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await p.route('**/api/v1/god/translation-languages**', async r => {
    if (!admin) return r.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Forbidden"}' });
    if (outage) return r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Translation languages could not be loaded."}' });
    if (r.request().method() === 'POST') { posts++; state = 'downloading'; }
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      active: state === 'downloading' ? 'de' : null,
      languages: [
        { code: 'en', name: 'English', bytes: 0, status: 'installed', message: null },
        { code: 'de', name: 'German', bytes: 140000000, status: state, message: state === 'failed' ? 'Installation failed. Existing languages are unchanged.' : null },
      ],
    }) });
  });
  await p.goto('http://localhost:5173');
  await p.waitForFunction(() => typeof window.login === 'function');
  await p.evaluate(async () => {
    const api = await import('/js/core/api-client.js'); api.setJwt('fixture'); api.setWorkspaceId('11111111-1111-4111-8111-111111111111');
    sessionStorage.setItem('maestro_user', JSON.stringify({ id: 'fixture', is_platform_admin: true }));
    window.login('Admin', 'Language Tester', 'LT', { userId: 'fixture' });
    (await import('/js/settings/index.js')).setSettingsTab('translation-languages');
  });
  let checks = 0;
  const check = (value, message) => { checks++; if (!value) throw Error(message); };
  await p.getByRole('button', { name: 'Install language: German', exact: true }).waitFor();
  check((await p.locator('#translation-language-list').innerText()).includes('English'), 'Installed language visible');
  await p.getByRole('button', { name: 'Install language: German', exact: true }).click();
  await p.waitForFunction(() => document.querySelector('#translation-language-status')?.textContent.includes('Installation is running'));
  check(posts === 1, 'Installation requested once');
  check((await p.locator('#translation-language-list').innerText()).includes('Downloading'), 'Progress stage visible');
  state = 'failed';
  await p.getByRole('button', { name: 'Refresh languages', exact: true }).click();
  await p.getByRole('button', { name: 'Retry installation: German', exact: true }).waitFor();
  check((await p.locator('#translation-language-list').innerText()).includes('Existing languages are unchanged'), 'Failure explains recovery');
  for (const width of [1280, 768, 390]) {
    await p.setViewportSize({ width, height: 900 });
    check(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No page overflow at ' + width);
    check((await p.getByRole('button', { name: 'Retry installation: German', exact: true }).boundingBox()).height >= 44, 'Install touch target at ' + width);
    if (screenshots) await p.screenshot({ path: `${screenshots}/translation-languages-${width}.png`, fullPage: true });
  }
  await p.getByRole('button', { name: 'Retry installation: German', exact: true }).focus();
  await p.keyboard.press('Enter');
  await p.waitForFunction(() => document.querySelector('#translation-language-status')?.textContent.includes('Installation is running'));
  check(posts === 2, 'Keyboard retry requests one installation');
  state = 'installed';
  await p.getByRole('button', { name: 'Refresh languages', exact: true }).click();
  await p.waitForFunction(() => document.querySelector('#translation-language-status')?.textContent === 'Languages are up to date.');
  check(await p.locator('[data-action="translationLanguages.install"]').count() === 0, 'Installed languages have no install button');
  outage = true; await p.getByRole('button', { name: 'Refresh languages', exact: true }).click();
  await p.waitForFunction(() => document.querySelector('#translation-language-status')?.textContent.includes('could not be loaded'));
  check(await p.getByRole('button', { name: 'Refresh languages', exact: true }).isEnabled(), 'Outage leaves Refresh usable');
  admin = false;
  await p.evaluate(async () => {
    sessionStorage.setItem('maestro_user', JSON.stringify({ id: 'fixture', is_platform_admin: false }));
    (await import('/js/settings/index.js')).setSettingsTab('translation-languages');
  });
  check(await p.getByRole('button', { name: 'Translation languages', exact: true }).count() === 0, 'Ordinary admin has no language-manager tab');
  check((await p.locator('.settings-panel').innerText()).includes('Only a Platform Admin'), 'Direct tab access is guarded');
  await p.close();
  return { checks, posts };
};
