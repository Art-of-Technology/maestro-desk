// Synthetic local ticket only; no live customer or outbound messages.
export default async function checkMacroCategory(page) {
  let checks = 0;
  const check = (value, message) => { if (!value) throw Error(message); checks++; };
  await page.route('**/api/**', route => route.fulfill({ json: {} }));
  await page.goto('http://localhost:5173');
  const id = await page.evaluate(async () => {
    window.login('Admin', 'Macro tester', 'MT');
    const d = await import('/js/core/data.js');
    d.CATEGORIES.splice(0,d.CATEGORIES.length,{key:'Payments',label:'Payments',is_active:true});
    d.CANNED_RESPONSES.splice(0,d.CANNED_RESPONSES.length,{id:'TPL-MACRO',text:'Play {game} at {link}'});
    d.MACROS.splice(0,d.MACROS.length,{id:'MAC-TEST',name:'Category and reply',actions:[{kind:'category',value:'Payments'},{kind:'reply',templateId:'TPL-MACRO'}]});
    const t=d.TICKETS[0]; t.categoryKey=null;
    (await import('/js/tickets/drafts.js')).clearAllDrafts(t.id);
    (await import('/js/tickets/detail.js')).openTicket(t.id);
    return t.id;
  });
  await page.locator('[data-compose-launch][data-tab="reply"]').click();
  const button=page.locator('.composer-actions [data-action="td.macroModal"]');
  check(await button.getAttribute('aria-label')==='Apply macro','Macro button needs accessible name');
  check(await button.evaluate(el=>el.previousElementSibling.dataset.action==='td.macroPanel'),'Macro button must follow templates');
  await button.focus(); await page.keyboard.press('Enter');
  const macro=page.getByRole('button',{name:/Category and reply/});
  await macro.focus(); await page.keyboard.press('Enter');
  await page.getByRole('dialog',{name:'Preview response'}).waitFor();
  check(await page.getByLabel('Ticket category',{exact:true}).inputValue()==='Payments','Category not applied');
  check(await page.locator('#toast-host').count()===0,'Success appeared before insertion');
  await page.getByLabel('{game}',{exact:true}).fill('Example game');
  await page.getByLabel('{link}',{exact:true}).fill('https://example.com');
  await page.getByRole('button',{name:'Insert response',exact:true}).click();
  await page.getByText('Reply draft inserted. Review it before sending.',{exact:true}).waitFor();
  check((await page.locator('.ql-editor').innerText()).includes('Play Example game at https://example.com'),'Reply draft missing');
  for(const width of [390,768,1280]) {
    await page.setViewportSize({width,height:900});
    await page.waitForTimeout(200);
    check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Toolbar overflows at '+width);
    check(await button.isVisible(),'Macro button hidden at '+width);
    const bounds=await button.boundingBox(); check(bounds.width>=24&&bounds.height>=24,'Macro target too small');
    await page.screenshot({path:'macro-category-'+width+'.png'});
  }
  return {checks,passed:true};
}
