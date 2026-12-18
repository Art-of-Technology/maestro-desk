// Run against the local static server via Playwright. All API traffic is mocked.
// Covers "Save as template" without AI (the list of swaps, Keep original, the
// edited-text guard) and the Template Rules configuration page.
export default async function checkTemplateRules(page) {
  let checks = 0;
  const assert = (ok, message) => { checks++; if (!ok) throw new Error(message); };
  const link = 'https://spacecasino.com/games/big-bass-splash';
  const reply = `Hi Ana, your €50 is on its way. Play Big Bass Splash at ${link} today.`;
  const segments = [{ text: 'Hi ' }, { original: 'Ana', placeholder: '{name}', detail: 'name' }, { text: ', your ' },
    { original: '€50', placeholder: '{amount}', detail: 'amount' }, { text: ' is on its way. Play Big Bass Splash at ' },
    { original: link, placeholder: '{link}', detail: 'link' }, { text: ' today.' }];
  let settings = { disabled: [], keep: [], replace: [] }, version = 0;
  const calls = { ai: 0, preview: [], puts: [], versions: [], saved: null };
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    let json = {}, status = 200;
    if (path.endsWith('/ai/messages')) { calls.ai++; calls.aiText = request.postDataJSON().messages[0].content; status = 402; json = { error: 'AI credit has run out' }; }
    else if (path.endsWith('/template-rules/preview')) {
      const body = request.postDataJSON(); calls.preview.push(body);
      json = body.ticketId ? { segments, text: segments.map(s => s.placeholder || s.text).join('') }
        : { segments: [{ text: 'Paid ' }, { original: '$5', placeholder: '{amount}', detail: 'amount' }], text: 'Paid {amount}' };
    } else if (path.endsWith('/template-rules')) {
      if (method === 'PUT') { const { version: sent, ...next } = request.postDataJSON(); calls.versions.push(sent); settings = next; calls.puts.push(settings); version++; }
      json = { settings, version };
    } else if (path.includes('/canned-responses') && method === 'POST') {
      calls.saved = request.postDataJSON();
      json = { canned_response: { id: 'fixture-template', display_id: 'TPL-TEST', ...calls.saved } };
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(json) });
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('http://localhost:5173');
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  const ticketId = await page.evaluate(async reply => {
    window.login('Admin', 'Template tester', 'TT');
    const data = await import('/js/core/data.js');
    const ticket = data.TICKETS[0];
    ticket.msgs = [{ r: 'customer', t: 'Where is my money?', a: 'Ana' }, { r: 'agent', t: reply, a: 'Template tester' }];
    // A saved ticket: only then is "Save as template" offered.
    ticket._uuid = '11111111-1111-4111-8111-111111111111';
    sessionStorage.setItem('maestro_jwt', 'fixture-only');
    sessionStorage.setItem('maestro_workspace_id', 'fixture-workspace');
    (await import('/js/tickets/detail.js')).openTicket(ticket.id);
    return ticket.id;
  }, reply);
  await page.locator('[data-action="td.saveTemplate"][data-msg-idx]').first().dispatchEvent('click');
  await page.waitForSelector('#compose-template-editor .ql-editor');
  const body = () => page.evaluate(() => window.Quill.find(document.getElementById('compose-template-editor')).getText().replace(/\n+$/, ''));
  await page.waitForFunction(() => window.Quill.find(document.getElementById('compose-template-editor')).getText().includes('{name}'));
  assert(calls.ai === 0, 'Save as template must not call AI');
  assert(calls.preview[0]?.ticketId && calls.preview[0].text === reply, 'The reply and its ticket must be sent to the rules');
  assert(await body() === 'Hi {name}, your {amount} is on its way. Play Big Bass Splash at {link} today.', 'Editor must open with details replaced');
  const rows = page.locator('#tpl-changes .tpl-change');
  assert(await rows.count() === 3, 'Each replaced detail must be listed');
  assert((await rows.nth(0).innerText()).replace(/\s+/g, ' ').includes('…Hi Ana, your €50'), 'Each row must show the words around the detail');
  const keepLink = rows.nth(2).getByRole('button', { name: /^Keep original: / });
  await keepLink.click();
  assert(await body() === `Hi {name}, your {amount} is on its way. Play Big Bass Splash at ${link} today.`, 'Keep original must put the link back');
  assert(await rows.nth(2).getByRole('button', { name: /^Replace again: / }).getAttribute('aria-pressed') === 'true', 'A kept detail must be marked');
  assert(await page.evaluate(() => document.activeElement?.dataset.action === 'templates.keepChange'), 'Focus must stay on the button that was used');
  await rows.nth(2).getByRole('button', { name: /^Replace again: / }).click();
  assert((await body()).endsWith('at {link} today.'), 'Replace again must restore the placeholder');
  await rows.nth(2).getByRole('button', { name: /^Keep original: / }).click();
  // Formatting is an edit too: bold must not be thrown away by the list.
  await page.evaluate(() => window.Quill.find(document.getElementById('compose-template-editor')).formatText(0, 2, 'bold', true, 'user'));
  await rows.nth(1).getByRole('button', { name: /^Keep original: / }).click();
  assert((await body()).includes('{amount}') && await page.locator('#compose-template-editor .ql-editor strong').count() === 1, 'A formatting-only edit must not be rebuilt');
  await page.evaluate(() => window.Quill.find(document.getElementById('compose-template-editor')).formatText(0, 2, 'bold', false, 'user'));
  // Once the agent types in the body, the list must not overwrite it.
  await page.evaluate(() => { const q = window.Quill.find(document.getElementById('compose-template-editor')); q.insertText(q.getLength() - 1, ' Good luck!', 'user'); });
  await rows.nth(1).getByRole('button', { name: /^Keep original: / }).click();
  assert((await body()).includes('{amount}') && (await body()).endsWith('Good luck!'), 'An edited body must not be rebuilt');
  assert((await page.locator('#tpl-changes [role="status"]').innerText()).includes('edited the text'), 'The agent must be told why nothing changed');
  // Tidy with AI is optional; with no credit the text stays as it is.
  const before = await body();
  await page.getByRole('button', { name: 'Tidy with AI', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#tpl-changes [role="status"]')?.textContent.includes('could not tidy'));
  assert(calls.ai === 1 && await body() === before, 'A failed AI tidy must leave the text unchanged');
  assert(calls.aiText === before, 'AI must be given the text as the agent has it now');
  await page.locator('#tpl-name').fill('Big Bass Splash MX');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForSelector('#modal-container .modal', { state: 'detached' });
  assert(calls.saved?.body === before && calls.saved.body.includes(link), 'The saved template must hold the kept link');

  // A reply too long for a template is refused, never cut short.
  const previews = calls.preview.length;
  await page.evaluate(async () => { const t = (await import('/js/core/data.js')).TICKETS[0]; t.msgs[1].t = 'x'.repeat(20001); });
  await page.locator('[data-action="td.saveTemplate"][data-msg-idx]').first().dispatchEvent('click');
  await page.waitForFunction(() => document.body.innerText.includes('longer than the 20,000 characters'));
  assert(calls.preview.length === previews && !await page.locator('#tpl-changes').count(), 'A long reply must not open a cut-off template');
  await page.evaluate(async reply => { (await import('/js/core/data.js')).TICKETS[0].msgs[1].t = reply; }, reply);

  // Mobile width: the list and its buttons stay inside the window.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.evaluate(async id => { (await import('/js/tickets/detail.js')).openTicket(id); }, ticketId);
  await page.locator('[data-action="td.saveTemplate"][data-msg-idx]').first().dispatchEvent('click');
  await page.waitForSelector('#tpl-changes .tpl-change');
  assert(await page.evaluate(() => [...document.querySelectorAll('#tpl-changes .tpl-change, #tpl-changes .btn')].every(el => {
    const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; })), 'The list must fit a phone screen');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 900 });

  // Configuration → Template Rules.
  await page.evaluate(async () => { document.querySelector('#modal-container .modal') && (await import('/js/core/modal.js')).closeModal(); (await import('/js/core/router.js')).nav('template-rules'); });
  await page.waitForSelector('#template-rules-keep');
  assert(await page.locator('.template-rules-page tbody tr').count() === 11, 'Every built-in detail must be listed');
  assert(await page.getByRole('checkbox', { name: 'Replace web links', exact: true }).isChecked(), 'Details are replaced by default');
  await page.locator('label.toggle:has(input[data-detail="link"]) .toggle-slider').click();
  await page.waitForFunction(() => document.querySelector('input[data-detail="link"]') && !document.querySelector('input[data-detail="link"]').checked);
  assert(calls.puts.at(-1).disabled.includes('link'), 'Switching a detail off must be saved');
  await page.locator('#template-rules-keep').fill('  Big Bass   Splash ');
  await page.locator('[data-action="templateRules.addKeep"]').click();
  await page.waitForSelector('[aria-label="Always keep"] li:has-text("Big Bass Splash")');
  assert(calls.puts.at(-1).keep[0] === 'Big Bass Splash', 'A kept phrase must be saved tidied');
  await page.locator('#template-rules-phrase').fill('Book of Dead');
  await page.locator('#template-rules-placeholder').fill('name');
  const puts = calls.puts.length;
  await page.locator('[data-action="templateRules.addReplace"]').click();
  assert(calls.puts.length === puts, 'A built-in placeholder name must be refused');
  await page.locator('#template-rules-placeholder').fill('{Game}');
  await page.locator('[data-action="templateRules.addReplace"]').click();
  await page.waitForSelector('[aria-label="Also replace"] li:has-text("Book of Dead")');
  assert(calls.puts.at(-1).replace[0].placeholder === 'game', 'The placeholder name must be saved in its plain form');
  await page.locator('#template-rules-test').fill('Paid $5');
  await page.getByRole('button', { name: 'Test rules', exact: true }).click();
  await page.waitForSelector('.template-rules-result');
  assert((await page.locator('#template-rules-result').innerText()).includes('Paid {amount}'), 'Try some text must show the result');
  assert(await page.locator('#template-rules-test').inputValue() === 'Paid $5', 'The typed text must stay in the box');
  await page.getByRole('button', { name: 'Remove Big Bass Splash', exact: true }).click();
  await page.waitForSelector('[aria-label="Always keep"] .template-rules-empty');
  assert(calls.puts.at(-1).keep.length === 0, 'Removing a kept phrase must be saved');
  assert(calls.versions.join() === '0,1,2,3', 'Each save must carry the version the page holds');
  return { checks };
}
