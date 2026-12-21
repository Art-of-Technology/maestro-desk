// Run with scripts/serve-spa.js; provider and API requests are fixtures.
export default async(page, screenshotDir)=>{
 const p=await page.context().newPage(); const user='translation-toggle-'+Date.now();let count=0,fail=false;const requests=[];
 await p.route('**/api/**',r=>r.fulfill({status:200,contentType:'application/json',body:'{}'}));
 await p.route('**/api/v1/ai/messages',async r=>{
  count++;const b=r.request().postDataJSON();let text;
  requests.push(b);
  if(b.engine==='ai')throw new Error('Thread translation must not request paid AI');
  if(b.action==='detect_language')text='French';
  else try{text=JSON.stringify(JSON.parse(b.messages[0].content).map(t=>'Translated '+t));}catch{text='Translated '+b.messages[0].content;}
  await p.waitForTimeout(70);
  const unavailable=fail===true||(typeof fail==='string'&&b.messages[0].content.includes(fail));
  await r.fulfill({status:unavailable?503:200,contentType:'application/json',body:JSON.stringify(unavailable?{error:'Translation service unavailable. No AI credit was used.'}:{text})});
 });
 const setup=async(user)=>{
  const api=await import('/js/core/api-client.js');api.setJwt('toggle-fixture');api.setWorkspaceId('11111111-1111-4111-8111-111111111111');
  window.login('Admin','Toggle Tester','TT',{userId:user});
  const tx=await import('/js/ai/translate.js');tx.setAgentPreferredLang('English');
  const {TICKETS}=await import('/js/core/data.js');const t=TICKETS[0];t.translateThread=false;t.subject='Bonjour sujet';
  t.msgs=[{_uuid:'customer-1',r:'customer',from:'Customer',t:'Hola mundo',html:'<p>Hola <strong>mundo</strong></p>',ts:'12:00'},
   {_uuid:'agent-1',r:'agent',from:'Agent',t:'Bonjour agent',ts:'12:01'},
   {_uuid:'note-1',r:'note',from:'Agent',t:'Bonjour note',ts:'12:02'}];
  (await import('/js/tickets/detail.js')).openTicket(t.id);return t.id;
 };
 await p.goto('http://localhost:5173');await p.waitForFunction(()=>typeof window.login==='function');
 const id=await p.evaluate(setup,user);let checks=0;const check=(v,m)=>{checks++;if(!v)throw new Error(m+' (requests='+count+')');};
 const toggle=on=>p.evaluate(async({id,on})=>await(await import('/js/ai/translate.js')).toggleThreadTranslate(id,on),{id,on});
 await p.evaluate(async id=>{const tx=await import('/js/ai/translate.js');await Promise.all([tx.toggleThreadTranslate(id,true),tx.toggleThreadTranslate(id,true),tx.toggleThreadTranslate(id,true)]);},id);
 check(count===8,'Repeated clicks translate the subject and each role once');
 check(await p.locator('#ticket-subject-'+id).textContent()==='Translated Bonjour sujet','Translated view includes subject');
 check(await p.evaluate(async()=> (await import('/js/core/data.js')).TICKETS[0].subject)==='Bonjour sujet','Saved subject remains original');
 check(await p.locator('.ticket-message-language').count()===3,'Whole conversation translated');
 await toggle(false);check(await p.locator('.ticket-message-language').count()===0,'Original hides translations');
 check(await p.locator('#ticket-subject-'+id).textContent()==='Bonjour sujet','Original restores subject');
 check(await p.evaluate(async()=> (await import('/js/core/data.js')).TICKETS[0].msgs.every(m=>!!m.translation)),'Original retains saved results');
 await p.reload();await p.waitForFunction(()=>typeof window.login==='function');await p.evaluate(setup,user);
 check(await p.getByRole('button',{name:'Original',exact:true}).getAttribute('aria-pressed')==='true','Refresh remembers Original');
 await toggle(true);check(count===8,'Switching views costs no requests');
 await p.reload();await p.waitForFunction(()=>typeof window.login==='function');await p.evaluate(setup,user);
 await p.waitForFunction(id=>document.getElementById('ticket-subject-'+id)?.textContent==='Translated Bonjour sujet',id);
 check(await p.getByRole('button',{name:'English',exact:true}).getAttribute('aria-pressed')==='true','Refresh restores translated view without clicking');
 await p.evaluate(async id=>{const {TICKETS}=await import('/js/core/data.js');const {openTicket}=await import('/js/tickets/detail.js');openTicket(TICKETS[1].id);openTicket(id);},id);
 check(await p.getByRole('button',{name:'English',exact:true}).getAttribute('aria-pressed')==='true','Reopening the ticket restores its view');
 await p.evaluate(async id=>await(await import('/js/ai/translate.js')).detectAndTranslateThread(id),id);
 check(count===8,'Refresh reuses persistent translations');
 await p.evaluate(async()=>{const t=(await import('/js/core/data.js')).TICKETS[0];t.msgs[1].t='Changed agent text';});
 await toggle(true);check(count===10,'Only changed message translated');
 await p.evaluate(async()=>{const t=(await import('/js/core/data.js')).TICKETS[0];t.msgs.push({_uuid:'new-1',r:'customer',from:'Customer',t:'New message',ts:'12:03'});(await import('/js/tickets/detail.js')).openTicket(t.id);});
 await p.evaluate(async id=>await(await import('/js/ai/translate.js')).detectAndTranslateThread(id),id);
 check(count===12,'New message translated once');
 await p.evaluate(async()=>{(await import('/js/ai/translate.js')).setAgentPreferredLang('German');});
 await p.evaluate(async id=>await(await import('/js/ai/translate.js')).detectAndTranslateThread(id),id);
 check(count===17,'New language translates subject and four messages');
 await p.evaluate(async()=>{(await import('/js/ai/translate.js')).setAgentPreferredLang('English');});
 await p.evaluate(async id=>await(await import('/js/ai/translate.js')).detectAndTranslateThread(id),id);
 check(count===17,'Returning to saved language costs no requests');
 check(await p.locator('#ticket-subject-'+id).textContent()==='Translated Bonjour sujet','Saved subject restored with saved language');
 const before=count;
 await p.evaluate(async()=>{(await import('/js/core/api-client.js')).setWorkspaceId('22222222-2222-4222-8222-222222222222');});
 await p.evaluate(async id=>(await import('/js/tickets/detail.js')).openTicket(id),id);
 check(await p.getByRole('button',{name:'Original',exact:true}).getAttribute('aria-pressed')==='true','Another workspace starts with its own view');
 await toggle(true);check(count===before+10,'Workspace caches isolated');
 await p.evaluate(setup,user+'-other');
 check(await p.getByRole('button',{name:'Original',exact:true}).getAttribute('aria-pressed')==='true','Another agent starts with their own view');
 await toggle(true);check(count===before+18,'Agent caches isolated');
 await p.evaluate(setup,user+'-failure');fail=true;await toggle(true);const failedCount=count;
 check((await p.locator('.ticket-translation-notice').innerText()).includes('Translation service unavailable'),'Service errors visible');
 await p.waitForTimeout(150);check(count===failedCount,'No automatic paid retry loop');
 fail=false;await toggle(true);check(count===failedCount+8,'Failure is not cached');
 fail='Unavailable old message';
 await p.evaluate(async()=>{const t=(await import('/js/core/data.js')).TICKETS[0];t.msgs.push({_uuid:'failed-old',r:'customer',t:'Unavailable old message',ts:'12:04'});(await import('/js/tickets/detail.js')).openTicket(t.id);});
 await p.waitForFunction(()=>document.querySelector('.ticket-translation-notice')?.textContent.includes('Translation service unavailable'));
 check((await p.locator('.ticket-message-language').allTextContents()).includes('Translation unavailable. Original shown.'),'Failed message clearly shows original');
 const afterOldFailure=count;
 await p.evaluate(async()=>{const t=(await import('/js/core/data.js')).TICKETS[0];t.msgs.push({_uuid:'live-incoming',r:'customer',t:'Hola nueva consulta',ts:'12:05'});(await import('/js/tickets/detail.js')).openTicket(t.id);});
 await p.waitForFunction(()=>document.body.textContent.includes('Translated Hola nueva consulta'));
 check(count===afterOldFailure+2,'Incoming message translates automatically despite an older failure');
 await p.waitForTimeout(150);check(count===afterOldFailure+2,'Failed messages are not retried automatically');
 await p.evaluate(async()=>{const t=(await import('/js/core/data.js')).TICKETS[0];window.failedThreadMessage=t.msgs.splice(t.msgs.findIndex(m=>m._uuid==='failed-old'),1)[0];(await import('/js/tickets/detail.js')).openTicket(t.id);});
 check(await p.locator('.ticket-translation-notice').isHidden(),'Removing a failed message clears its notice without requests');
 await p.evaluate(async()=>{const t=(await import('/js/core/data.js')).TICKETS[0];t.msgs.push(window.failedThreadMessage);delete window.failedThreadMessage;(await import('/js/tickets/detail.js')).openTicket(t.id);});
 check(await p.getByRole('button',{name:'Retry translation',exact:true}).isVisible(),'Restoring a failed message restores Retry without requests');
 check(count===afterOldFailure+2,'Refreshing the failure notice sends no requests');
 fail=false;await p.getByRole('button',{name:'Retry translation',exact:true}).click();
 await p.waitForFunction(()=>document.querySelector('.ticket-translation-notice')?.hidden===true);
 check(count===afterOldFailure+4,'Retry requests only the failed message');
 const beforeEdit=count;
 await p.getByRole('button',{name:'Edit subject',exact:true}).click();
 check(await p.locator('#edit-ticket-subject').inputValue()==='Bonjour sujet','Editor uses original subject');
 await p.locator('#edit-ticket-subject').fill('Nouveau sujet <b>urgent</b>');
 await p.locator('[data-action="modal.confirm"]').click();
 await p.waitForFunction(id=>document.getElementById('ticket-subject-'+id)?.textContent==='Translated Nouveau sujet <b>urgent</b>',id);
 check(count===beforeEdit+2,'Editing retranslates only the subject');
 check(await p.locator('#ticket-subject-'+id+' b').count()===0,'Subject translation renders as text');
 await toggle(false);
 check(await p.locator('#ticket-subject-'+id).textContent()==='Nouveau sujet <b>urgent</b>','Original uses edited subject');
 await toggle(true);check(count===beforeEdit+2,'Edited subject is cached');
 const refreshedTicket=await p.evaluate(async()=>{
  const t=(await import('/js/core/data.js')).TICKETS[0];t._uuid=t.id;t._detailLoaded=true;
  return {subject:t.subject,status_key:t.status,priority_key:t.priority,updated_at:new Date().toISOString(),messages:[
   ...t.msgs.map(m=>({id:m._uuid,role:m.r,body:m.t,body_html:m.html,author_label:m.from,created_at:new Date().toISOString()})),
   {id:'push-incoming',role:'customer',body:'Consulta recibida en vivo',author_label:'Customer',created_at:new Date().toISOString()},
  ]};
 });
 await p.route('**/api/v1/tickets/'+id,r=>r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ticket:refreshedTicket})}));
 const beforeRefresh=count;
 await p.evaluate(async id=>(await import('/js/tickets/detail.js')).reloadTicketByUuid(id),id);
 await p.waitForFunction(()=>document.body.textContent.includes('Translated Consulta recibida en vivo'));
 const refreshedTranslations=requests.slice(beforeRefresh).filter(r=>r.action==='translate');
 check(refreshedTranslations.length===1&&refreshedTranslations[0].messages[0].content==='Consulta recibida en vivo','Live ticket reload keeps the translated view and reuses old translations');
 for(const width of [1280,768,390]){
  await p.setViewportSize({width,height:900});const box=await p.locator('.ticket-language-toggle').boundingBox();
  check(box.x>=0&&box.x+box.width<=width,'Language toggle fits '+width);
  const minHeight=await p.evaluate(()=>matchMedia('(pointer:coarse)').matches?44:32);
  check((await p.getByRole('button',{name:'Original',exact:true}).boundingBox()).height>=minHeight,'Toggle target fits input device '+width);
 }
 await p.getByRole('button',{name:'Original',exact:true}).focus();await p.keyboard.press('Enter');
 check(await p.getByRole('button',{name:'Original',exact:true}).getAttribute('aria-pressed')==='true','Keyboard switches original view');
 check(await p.evaluate(()=>document.activeElement?.dataset.action==='td.originalConversation'),'Keyboard focus survives switching');
 if(screenshotDir) await p.screenshot({path:screenshotDir+'/translation-toggle-390.png'});
 await p.setViewportSize({width:1280,height:900});await toggle(true);await p.waitForTimeout(150);
 if(screenshotDir) await p.screenshot({path:screenshotDir+'/translation-toggle-1280.png'});
 await p.close();return {checks,requests:count};
};
