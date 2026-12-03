// Synthetic local ticket only; API calls are mocked and no customer email is sent.
export default async function checkNewTicketMacros(page) {
  let checks = 0;
  const writes = [], errors = [];
  const check = (ok, message) => { if (!ok) throw Error(message); checks++; };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.route('**/api/**', route => {
    if (!['GET','OPTIONS'].includes(route.request().method())) writes.push(route.request().url());
    return route.fulfill({json:{}});
  });
  await page.goto('http://localhost:5173');
  await page.evaluate(async () => {
    window.login('Admin', 'Macro tester', 'MT');
    const d = await import('/js/core/data.js');
    d.CATEGORIES.splice(0,d.CATEGORIES.length,{key:'payments',label:'Payments',is_active:true},{key:'account',label:'Account',is_active:true});
    d.TAG_LIBRARY.push({tag:'macro-test'});
    d.CANNED_RESPONSES.push({id:'TPL-NEW',name:'New reply',text:'Play {game} at {link}. Reference {ticket}.'});
    const steps=[{kind:'tag',value:'macro-test'},{kind:'category',value:'payments'},{kind:'priority',value:'high'},{kind:'assign',value:d.AGENTS[0].name},{kind:'reply',templateId:'TPL-NEW'}];
    d.MACROS.splice(0,d.MACROS.length,{id:'MAC-NEW',name:'New ticket macro',actions:steps},
      {id:'MAC-NOTE',name:'Saved ticket only',actions:[steps[0],{kind:'note',text:'Note'}]},
      {id:'MAC-MISSING',name:'Missing template',actions:[steps[0],{kind:'reply',templateId:'gone'}]},
      {id:'MAC-CATEGORY',name:'Missing category',actions:[steps[0],{kind:'category',value:'gone'}]});
    await (await import('/js/tickets/new-ticket.js')).showNewTicketModal(null,d.CUSTOMERS[0].id);
  });
  const button=page.getByRole('button',{name:'Apply macro',exact:true});
  const editor=page.locator('#compose-new-ticket .ql-editor');
  await editor.waitFor();
  await page.locator('#nt-subj').fill('Keep this subject');
  await page.locator('#nt-cat').selectOption('account');
  await editor.fill('Keep my text.');
  check(await button.evaluate(el=>el.previousElementSibling.dataset.action==='nt.responses'),'Macro must be beside templates');
  for (const name of ['Saved ticket only','Missing template','Missing category']) {
    await button.click(); await page.getByRole('button',{name:new RegExp(name)}).click();
    check(await page.locator('#nt-cat').inputValue()==='account','Invalid macro changed category');
    check((await editor.innerText()).includes('Keep my text.'),'Invalid macro changed text');
    check(!await page.locator('.nt-writing').innerText().then(t=>t.includes('macro-test')),'Invalid macro partially applied tag');
  }
  await button.focus(); await page.keyboard.press('Enter');
  await page.getByRole('button',{name:/New ticket macro/}).focus(); await page.keyboard.press('Enter');
  await page.getByRole('dialog',{name:'Preview response'}).waitFor();
  check(await page.locator('#nt-cat').inputValue()==='payments','Category missing');
  check(await page.locator('#nt-pri').inputValue()==='high','Priority missing');
  check(await page.locator('#nt-agent').inputValue()!=='__auto__','Assignee missing');
  check((await page.locator('.nt-writing').innerText()).includes('macro-test'),'Tag missing');
  await page.getByLabel('{game}',{exact:true}).fill('Example game');
  await page.getByLabel('{link}',{exact:true}).fill('https://example.test');
  await page.getByRole('button',{name:'Insert response',exact:true}).click();
  await page.getByText('Reply draft inserted. Review it before sending.',{exact:true}).waitFor();
  const text=await editor.innerText();
  check(text.includes('Keep my text.')&&text.includes('Play Example game at https://example.test'),'Reply lost or replaced typed text');
  check(text.includes('{ticket}'),'Ticket variable must wait for creation');
  check(await page.locator('#nt-subj').inputValue()==='Keep this subject','Subject lost');
  check(writes.length===0,'Applying draft macro must not write to API');
  await page.waitForTimeout(6000);
  for (const width of [390,768,1280]) {
    await page.setViewportSize({width,height:900});
    await button.scrollIntoViewIfNeeded();
    check(await button.isVisible(),'Button hidden at '+width);
    check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Overflow at '+width);
    await page.screenshot({path:'new-ticket-macros-'+width+'.png'});
  }
  await page.locator('#nt2-draft-btn').click();
  await page.locator('.new-ticket-workspace').waitFor({state:'detached'});
  const saved=await page.evaluate(async()=>{
    const d=await import('/js/core/data.js');const t=d.TICKETS[0];
    return {t,draft:(await import('/js/tickets/drafts.js')).loadDraft(t.id,'reply')};
  });
  check(saved.t.category==='Payments'&&saved.t.priority==='high'&&saved.t.tags.includes('macro-test'),'Draft details not saved');
  check(saved.t.msgs.length===0,'Saving draft sent a reply');
  check(JSON.stringify(saved.draft).includes('Example game'),'Reply not saved in draft');
  check(errors.length===0,'Browser errors: '+errors.join('; '));
  return {checks,passed:true};
}
