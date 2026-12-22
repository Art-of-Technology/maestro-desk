// Run against serve-spa.js; all API traffic is synthetic, no messages are sent.
export default async (page, screenshots) => {
  const p = await page.context().newPage();
  let languages = ['English', 'Spanish', 'Finnish'], outage = false, checks = 0;
  const check = (ok, message) => { checks++; if (!ok) throw Error(message); };
  await p.route('**/api/**', r => r.fulfill({ json: {} }));
  await p.route('**/api/v1/ticket-statuses', r => r.fulfill({ json: { statuses: [{ key: 'open', label: 'Open', base_key: 'open', is_active: true, send_survey: false }] } }));
  await p.route('**/api/v1/ai/status', r => r.fulfill({ json: { configured: false, balance_micro: 0, builtin_translation: outage ? [] : languages } }));
  try {
    await p.goto('http://localhost:5173');
    await p.waitForFunction(() => typeof window.login === 'function');
    await p.evaluate(async () => {
      const api = await import('/js/core/api-client.js');
      api.setJwt('fixture'); api.setWorkspaceId('11111111-1111-4111-8111-111111111111');
      window.login('Admin', 'Language Tester', 'LT', { userId: 'fixture' });
      const { TICKETS } = await import('/js/core/data.js');
      const ticket = TICKETS[0];
      ticket.customerLanguageManual = true; ticket.detectedCustomerLang = 'Spanish';
      (await import('/js/tickets/detail.js')).openTicket(ticket.id);
    });
    const existing = p.getByRole('combobox', { name: 'Customer language', exact: true });
    await p.locator('.ticket-language > summary').click();
    await p.waitForFunction(() => document.querySelector('[aria-label="Customer language"] option[value="German"]')?.textContent.includes('unavailable'));
    check(await existing.inputValue() === 'Spanish', 'Existing ticket selection retained');
    check(await existing.locator('option[value="German"]').isEnabled(), 'Unavailable language remains selectable');
    languages = [...languages, 'German'];
    await existing.focus();
    await p.waitForFunction(() => document.querySelector('[aria-label="Customer language"] option[value="German"]')?.textContent === 'German (translation available)');
    for (const width of [1280, 768, 390]) {
      await p.setViewportSize({ width, height: 900 });
      check(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Ticket has no overflow at ' + width);
      if (screenshots) await p.screenshot({ path: `${screenshots}/language-picker-ticket-${width}.png` });
    }
    await p.evaluate(async () => (await import('/js/tickets/new-ticket.js')).showNewTicketModal());
    const fresh = p.locator('#nt2-language');
    await fresh.waitFor();
    await p.waitForFunction(() => document.querySelector('#nt2-language option[value="German"]')?.textContent === 'German (translation available)');
    check(await fresh.inputValue() === '', 'New ticket retains As written');
    await fresh.selectOption('Japanese');
    check(await fresh.inputValue() === 'Japanese', 'Annotated labels preserve submitted language value');
    check((await p.locator('#nt2-translation-availability').innerText()).includes('You can still write in Japanese'), 'Unavailable selection explains manual reply');
    for (const width of [1280, 768, 390]) {
      await p.setViewportSize({ width, height: 900 });
      await fresh.scrollIntoViewIfNeeded();
      check(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'New ticket has no overflow at ' + width);
      if (screenshots) await p.screenshot({ path: `${screenshots}/language-picker-new-${width}.png` });
    }
    outage = true;
    await fresh.focus(); await fresh.press('Space'); await fresh.press('Escape');
    await p.waitForFunction(() => document.querySelector('#nt2-language option[value="Spanish"]')?.textContent.includes('unknown'));
    check((await p.locator('#nt2-translation-availability').innerText()).includes('could not be checked'), 'Outage is not described as missing packages');
    check(await fresh.inputValue() === 'Japanese', 'Outage leaves selected language intact');
    check(await fresh.getAttribute('aria-describedby') === 'nt2-language-hint nt2-translation-availability', 'Both hints associated with control');
    return { checks };
  } finally { await p.close(); }
};
