// Run against scripts/serve-spa.js in an isolated browser. All API calls are fixtures.
export default async function checkTranslation(page) {
  const p = await page.context().newPage();
  let unavailable = false;
  const requests = [];
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  await p.route('**/api/**', r => r.fulfill({ json: {} }));
  await p.route('**/api/v1/ai/status', r => r.fulfill({ json: { configured: false, balance_micro: 0, builtin_translation: ['English', 'Spanish', 'Finnish'] } }));
  await p.route('**/api/v1/ai/messages', async r => {
    const b = r.request().postDataJSON(); requests.push(b);
    if (b.action === 'detect_language') return r.fulfill({ json: { text: 'English', model: 'built-in', cost_micro: 0 } });
    if (unavailable) return r.fulfill({ status: 503, json: { error: 'Respovia could not translate this text. No AI credit was used.', code: 'builtin_translation_unavailable' } });
    const text = b.targetLanguage === 'Spanish' ? 'Gracias por contactar con nuestro equipo.' : 'Thank you for contacting our team.';
    return r.fulfill({ json: { text: b.translateFormat === 'array' ? JSON.stringify([text]) : text, model: 'built-in-translate', cost_micro: 0, flagged: false } });
  });
  try {
    await p.goto('http://localhost:5173');
    await p.waitForFunction(() => typeof window.login === 'function');
    await p.evaluate(async () => {
      const api = await import('/js/core/api-client.js');
      api.setJwt('translation-fixture'); api.setWorkspaceId('11111111-1111-4111-8111-111111111111');
      window.login('Admin', 'Translation tester', 'TT', { userId: 'translation-tester' });
      const tx = await import('/js/ai/translate.js');
      const ticket = { id: 'preview-fixture', subject: 'Account update', msgs: [], autoTranslateReplies: true, customerLanguageManual: true, detectedCustomerLang: 'Spanish' };
      window.runTranslationCheck = () => {
        window.translationResult = undefined; window.translationError = undefined;
        void tx.prepareAndConfirmCustomerReply(ticket, 'Thank you for contacting our team.', '<p>Thank you for contacting our team.</p>')
          .then(r => { window.translationResult = r; }, e => { window.translationError = e.message; });
      };
      window.runTranslationCheck();
    });
    await p.locator('#reply-preview').waitFor();
    await p.waitForFunction(() => document.getElementById('reply-preview-back')?.textContent.includes('Thank you'));
    check((await p.locator('#reply-preview').innerText()).includes('No AI credit is used'), 'Preview identifies free translation');
    check((await p.locator('#reply-preview').innerText()).includes('Gracias por contactar'), 'Preview shows the customer translation');
    check((await p.locator('#reply-preview-subject').innerText()).includes('Gracias por contactar'), 'First-message subject is previewed');
    check((await p.locator('#reply-preview-back').innerText()).includes('Subject:'), 'Subject is translated back too');
    await p.locator('.reply-preview-actions').getByRole('button', { name: 'Back to draft', exact: true }).click();
    await p.waitForFunction(() => window.translationResult === null);
    await p.evaluate(() => window.runTranslationCheck());
    await p.locator('#reply-preview').waitFor();
    await p.locator('.reply-preview-actions').getByRole('button', { name: 'Send', exact: true }).click();
    await p.waitForFunction(() => window.translationResult?.subjectTranslation);
    check((await p.evaluate(() => window.translationResult.subjectTranslation.text)) === 'Gracias por contactar con nuestro equipo.', 'Confirmation retains the previewed subject');
    unavailable = true;
    await p.evaluate(() => window.runTranslationCheck());
    await p.waitForFunction(() => !!window.translationError);
    check(await p.locator('#reply-preview').count() === 0, 'Unavailable translation does not open a misleading preview');
    check((await p.evaluate(() => window.translationError)).includes('No AI credit was used'), 'Failure explains that AI was not used');
    check(requests.every(b => b.engine !== 'ai'), 'Neither translation nor translate-back opts into AI');
    return { checks: 8, requests: requests.length };
  } finally { await p.close(); }
}
