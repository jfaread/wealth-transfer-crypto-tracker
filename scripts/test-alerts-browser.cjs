const {chromium}=require('playwright');
const fs=require('node:fs/promises');
const assert=require('node:assert/strict');

const SITE='https://jfaread.github.io/wealth-transfer-crypto-tracker/';
const API='https://crypto-watch-alerts.qa.workers.dev';
const KEY='wtct-alerts-v1';
const IDS=['BTC','ETH','BNB','XRP','SOL','SHIB','KISHU','WKC','CREPE'];
const DEVICE='cb54d1cb-2489-4472-a6ce-d0959789a956';
const TOKEN=DEVICE+'.'+'1'.repeat(64); // Deliberately synthetic; no live account exists.
const TYPES={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.svg':'image/svg+xml','.wav':'audio/wav'};

(async()=>{
 const {applySiteCsp}=await import('../scripts/build-site.mjs');
 const {COINS}=await import('../alerts/core.mjs');
 const {generateVAPIDKeys}=await import('web-push');
 const vapid=generateVAPIDKeys();
 const html=await fs.readFile('_site/index.html','utf8');
 const browser=await chromium.launch(require('./browser-launch.cjs')());
 const cors={'Access-Control-Allow-Origin':'https://jfaread.github.io','Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Allow-Methods':'GET,POST,PUT,DELETE,OPTIONS'};
 const config=(unavailable=[])=>({version:1,enabled:true,vapidPublicKey:vapid.publicKey,coins:IDS.map(id=>({id,name:id,enabled:!unavailable.includes(id),source:COINS[id].source,maxAgeMs:60000,reason:unavailable.includes(id)?'Waiting for a fresh, verified source observation.':null}))});

 async function mockBrowser(context){
  await context.addInitScript(({site,key})=>{
   window.__alertProbe={permissions:0,subscriptions:0,unsubscribes:0,registrations:0};
   window.__alertListeners={};
   let permission='default',subscription=null;
   function NotificationMock(){}
   Object.defineProperty(NotificationMock,'permission',{get:()=>permission});
   NotificationMock.requestPermission=async()=>{window.__alertProbe.permissions++;permission='granted';return permission;};
   Object.defineProperty(window,'Notification',{configurable:true,value:NotificationMock});
   Object.defineProperty(window,'PushManager',{configurable:true,value:function(){}});
   const registration={scope:site,active:{state:'activated'},pushManager:{
    getSubscription:async()=>subscription,
    subscribe:async()=>{window.__alertProbe.subscriptions++;subscription={
     options:{applicationServerKey:Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')),x=>x.charCodeAt(0)).buffer},
     toJSON:()=>({endpoint:'https://fcm.googleapis.com/fcm/send/qa-only',keys:{p256dh:key,auth:'AQEBAQEBAQEBAQEBAQEBAQ'}}),
     unsubscribe:async()=>{window.__alertProbe.unsubscribes++;subscription=null;return true;}
    };return subscription;}
   }};
   Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{
    register:async(url,options)=>{if(url!==site+'sw.js'||options.scope!==new URL(site).pathname)throw Error('Wrong worker scope');window.__alertProbe.registrations++;return registration;},
    getRegistration:async()=>registration,
    addEventListener:(type,handler)=>{window.__alertListeners[type]=handler;}
   }});
  },{site:SITE,key:vapid.publicKey});
 }

 async function mount(context,active=false,apiHandler=null){
  const localConfig={version:1,apiBase:active?API:null};
  const body=applySiteCsp(html,localConfig);
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin===API){
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    // Public chart refreshes share this origin but do not enrol a device or
    // belong to the authenticated alert request sequence under test.
    if(req.method()==='GET'&&u.pathname==='/v1/quotes'){
     assert.equal(req.headers().authorization,undefined,'Chart quotes must not carry a device token');
     return route.abort();
    }
    if(apiHandler)return apiHandler(route);
    return route.abort();
   }
   if(req.url().startsWith(SITE)){
    let path=u.pathname.slice(new URL(SITE).pathname.length)||'index.html';
    if(path==='index.html')return route.fulfill({contentType:'text/html',body});
    if(path==='alerts-config.json')return route.fulfill({contentType:'application/json',body:JSON.stringify(localConfig)});
    if(!/^(?:assets\/[a-z.-]+|icons\/[a-z0-9.-]+|data\/[a-zA-Z0-9.-]+|manifest\.webmanifest|sw\.js)$/.test(path))return route.abort();
    try{return route.fulfill({contentType:TYPES[path.slice(path.lastIndexOf('.'))]||'application/octet-stream',body:await fs.readFile('_site/'+path)});}catch{return route.abort();}
   }
   await route.abort(); // No external market, messaging or analytics calls.
  });
 }

 async function open(page){
  await page.goto(SITE,{waitUntil:'domcontentloaded'});
  await page.getByRole('button',{name:'Price alerts',exact:true}).click();
  await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
 }
 async function add(page,coin,price){
  await page.locator('#wa-coin').selectOption(coin);
  await page.locator('#wa-threshold').fill(price);
  await page.locator('#wa-save-rule').click();
  await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
 }

 try{
  for(const width of [320,390,768,1440]){
   const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'});
   await mockBrowser(context);await mount(context);
   const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
   await open(page);
   assert.match(await page.locator('#wa-status').innerText(),/not enabled yet/);
   assert.equal(await page.locator('#wa-connect').isVisible(),false);
   await add(page,'KISHU','0.000000000000000000000001');
   assert.match(await page.locator('#wa-draft-rules').innerText(),/0\.000000000000000000000001/);
   assert.match(await page.locator('#wa-draft-rules').innerText(),/not active/);
   await add(page,'BTC','1e-8');
   assert.equal(await page.locator('#wa-threshold').getAttribute('aria-invalid'),'true');
   assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),1);
   assert.deepEqual(await page.evaluate(()=>window.__alertProbe),{permissions:0,subscriptions:0,unsubscribes:0,registrations:0});
   const size=await page.locator('#wtct-alerts-dialog').evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,body:document.documentElement.scrollWidth,viewport:innerWidth}));
   assert(size.scroll<=size.width+1&&size.body<=size.viewport,JSON.stringify({width,...size}));
   await fs.mkdir('qa',{recursive:true});await page.screenshot({path:`qa/alerts-${width}.png`});
   await page.keyboard.press('Escape');assert.equal(await page.locator('#wtct-alerts-dialog').isVisible(),false);
   assert.equal(await page.locator('#wtct-alerts-open').evaluate(el=>el===document.activeElement),true);
   await page.reload({waitUntil:'domcontentloaded'});await page.locator('#wtct-alerts-open').click();
   await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
   assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),1);
   assert.deepEqual(errors,[]);
   assert.equal(await page.locator('#wa-coin option').count(),9);
   await add(page,'SHIB','0.000004150000000001');
   assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),2);
   const shibDraft=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).drafts.find(rule=>rule.coin==='SHIB'),KEY);
   assert.equal(shibDraft.threshold,'0.000004150000000001');
   assert.equal(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).auth,KEY),null);
   assert.match(await page.locator('#wa-message').innerText(),/not active/);
   assert.equal(await page.evaluate(()=>window.__alertProbe.permissions),0);
   assert.equal(await page.locator('#wa-server-section').isVisible(),false);
   console.log(`PASS: inactive draft, exact tiny decimal, no permission prompt, keyboard focus and layout at ${width}px.`);
   await context.close();
  }

  // The XRP clip is an original, self-hosted WAV. Real browser playback must
  // start directly from Test sound, not from a delayed WebAudio resume().
  const sound = await fs.readFile('_site/assets/xrp-alert.wav');
  assert.equal(sound.toString('ascii',0,4),'RIFF');
  assert.equal(sound.toString('ascii',8,12),'WAVE');
  assert(sound.length>1024&&sound.length<100000,'Alert must be short and self-hosted');
  assert(html.includes('id="wa-xrp-player"'),'Missing built-in sound player');
  const soundCtx=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'});
  await mockBrowser(soundCtx);await mount(soundCtx);
  const soundPage=await soundCtx.newPage(),soundErrors=[];
  soundPage.on('pageerror',error=>soundErrors.push(error.message));
  await open(soundPage);
  assert.equal(await soundPage.locator('#wa-xrp-clip').count(),0,'iPhone users must not choose files');
  await soundPage.evaluate(()=>{
    const player=document.querySelector('#wa-xrp-player'),original=player.play.bind(player);
    window.__soundCalls=0;
    player.play=function(){window.__soundCalls++;return original();};
  });
  await soundPage.locator('#wa-xrp-preview').click();
  await soundPage.getByText(/Test sound started/).waitFor({timeout:6000});
  assert.equal(await soundPage.evaluate(()=>window.__soundCalls),1,'single tap should start HTML media');
  assert.equal(await soundPage.locator('#wa-xrp-player').evaluate(x=>x.error),null,'WAV must load');
  await soundPage.locator('#wa-xrp-mute').click();
  const validXrp={type:'wtct-price-alert',version:1,eventId:'sound-xrp-90',title:'XRP price alert',body:'XRP crossed below $0.90. Observed $0.899 on Kraken XRP/USD.',url:SITE,observedAt:Date.now(),expiresAt:Date.now()+120000,expired:false};
  const deliver=message=>soundPage.evaluate(({message,site})=>window.__alertListeners.message({source:{scriptURL:site+'sw.js'},data:message}),{message,site:SITE});
  await deliver(validXrp);
  assert.equal(await soundPage.evaluate(()=>window.__soundCalls),1,'muting must suppress automatic playback');
  assert.equal(await soundPage.locator('#wa-banner-title').innerText(),'XRP Alert');
  await soundPage.locator('#wa-xrp-mute').click();
  await deliver({...validXrp,eventId:'sound-xrp-80',body:'XRP crossed below $0.80. Observed $0.799 on Kraken XRP/USD.'});
  await soundPage.waitForFunction(()=>window.__soundCalls===2);
  await deliver({...validXrp,eventId:'sound-other',title:'BTC price alert',body:'BTC crossed below $0.90. Observed $0.80 on Kraken BTC/USD.'});
  await deliver({...validXrp,eventId:'sound-unknown',body:'XRP crossed below $0.85. Observed $0.84 on Kraken XRP/USD.'});
  assert.equal(await soundPage.evaluate(()=>window.__soundCalls),2,'other assets and thresholds must stay silent');
  await soundPage.reload({waitUntil:'domcontentloaded'});
  assert.match(await soundPage.locator('#wa-xrp-sound-status').innerText(),/sound is enabled/);
  assert.deepEqual(soundErrors,[]);
  console.log('PASS: self-hosted WAV on one tap; XRP trigger, mute, specificity and no file picker.');
  await soundCtx.close();

  // The first enrolment can start a previously idle feed. Draft activation must
  // use its refreshed capabilities, without requiring a separate Check service.
  for(const failFreshConfig of [false,true]){
   const cold=await browser.newContext({viewport:{width:390,height:900},reducedMotion:'reduce'});
   await mockBrowser(cold);
   let registered=false,saved=[],revision=0;
   const records=[];
   const reply=(route,value,status=200)=>route.fulfill({status,contentType:'application/json',headers:cors,body:JSON.stringify(value)});
   await mount(cold,true,async route=>{
    const req=route.request(),path=new URL(req.url()).pathname,method=req.method();
    records.push(method+' '+path);
    if(path==='/v1/config'){
     if(registered&&failFreshConfig)return reply(route,{error:{code:'temporarily_unavailable'}},503);
     const value=config(['KISHU']);
     if(!registered)value.coins=value.coins.map(coin=>({...coin,enabled:false,reason:coin.enabled?'Waiting for the first fresh quote.':coin.reason}));
     return reply(route,value);
    }
    if(path==='/v1/devices'&&method==='POST'){
     registered=true;return reply(route,{deviceId:DEVICE,token:TOKEN,rules:[],revision:0},201);
    }
    assert(registered);assert.equal(req.headers().authorization,'Bearer '+TOKEN);
    if(path==='/v1/device'&&method==='GET')return reply(route,{deviceId:DEVICE,rules:saved,revision,events:[],monitor:{status:'live',lastObservedAt:Date.now()}});
    if(path==='/v1/rules'&&method==='PUT'){
     const input=req.postDataJSON();assert.equal(input.revision,revision);
     saved=input.rules;revision++;return reply(route,{rules:saved,revision});
    }
    throw Error('Unexpected first-enrolment API request');
   });
   const page=await cold.newPage();await open(page);
   await add(page,'BTC','100');await add(page,'KISHU','0.0000000001');
   assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),2);
   await page.locator('#wa-connect').click();await page.getByText(/Notification permission is allowed/).waitFor();
   await page.locator('#wa-connect').click();
   await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
   assert.equal(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).auth.token,KEY),TOKEN,'the device token must survive the post-registration capability check');
   assert.deepEqual(records.slice(0,4),['GET /v1/config','POST /v1/devices','GET /v1/device','GET /v1/config']);
   if(failFreshConfig){
    assert.equal(saved.length,0);assert.equal(records.length,4);
    assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),2);
    assert.match(await page.locator('#wa-message').innerText(),/saved settings have been kept/);
   }else{
    assert.equal(records[4],'PUT /v1/rules');assert.equal(records.length,5);
    assert.deepEqual(saved.map(rule=>({coin:rule.coin,threshold:rule.threshold,enabled:rule.enabled})),[{coin:'BTC',threshold:'100',enabled:true}]);
    assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),1);
    assert.match(await page.locator('#wa-draft-rules').innerText(),/KISHU/);
    await page.locator('#wa-coin').selectOption('BTC');
    assert.equal(await page.locator('#wa-save-rule').innerText(),'Save alert with the monitor');
   }
   await cold.close();
  }
  console.log('PASS: first enrolment refreshes feed capabilities before activating a supported draft; unavailable-token drafts and device access survive a failed capability refresh.');

  const context=await browser.newContext({viewport:{width:390,height:900},reducedMotion:'reduce'});
  await mockBrowser(context);
  let registered=false,revision=0,saved=[],conflict=false,failDelete=true,testRequests=0,unavailable=[];
  const records=[];
  const reply=(route,value,status=200)=>route.fulfill({status,contentType:'application/json',headers:cors,body:JSON.stringify(value)});
  const monitor={status:'live',lastObservedAt:Date.now(),message:'Monitoring fresh USD quotes. Delivery is best effort.'};
  await mount(context,true,async route=>{
   const req=route.request(),path=new URL(req.url()).pathname,method=req.method();
   records.push({path,method});assert.equal(new URL(req.url()).search,'');
   if(path==='/v1/config')return reply(route,config(unavailable));
   if(path==='/v1/devices'&&method==='POST'){
    const input=req.postDataJSON();assert.equal(input.consentVersion,'2026-11-13');assert(input.operationId);assert(input.subscription.endpoint.endsWith('/qa-only'));
    registered=true;return reply(route,{deviceId:DEVICE,token:TOKEN,rules:[],revision:0},201);
   }
   assert.equal(req.headers().authorization,'Bearer '+TOKEN);
   if(!registered)return reply(route,{error:{code:'not_authorised'}},401);
   if(path==='/v1/device'&&method==='GET')return reply(route,{deviceId:DEVICE,rules:saved,revision,events:[],monitor});
   if(path==='/v1/rules'&&method==='PUT'){
    const input=req.postDataJSON();
    if(conflict){conflict=false;revision++;return reply(route,{error:{code:'revision_conflict'}},409);}
    assert.equal(input.revision,revision);saved=input.rules;revision++;return reply(route,{rules:saved,revision});
   }
   if(path==='/v1/test'){testRequests++;return reply(route,{eventId:'qa-test',status:'queued'},202);}
   if(path==='/v1/device'&&method==='DELETE'){
    if(failDelete){failDelete=false;return reply(route,{error:{code:'temporarily_unavailable'}},503);}
    registered=false;saved=[];return reply(route,{deleted:true});
   }
   throw Error('Unexpected QA API path');
  });
  const page=await context.newPage();await open(page);
  assert.equal(await page.evaluate(()=>window.__alertProbe.permissions),0);
  await page.locator('#wa-connect').click();await page.getByText(/Notification permission is allowed/).waitFor();
  assert.equal(registered,false,'permission alone must not claim a server connection');
  await page.locator('#wa-connect').click();await page.getByText(/^This device is connected\. 0 enabled rules/).waitFor();
  assert.equal(await page.evaluate(()=>window.__alertProbe.subscriptions),1);
  await add(page,'BTC','100.0000');assert.equal(saved[0].threshold,'100');
  for(const [coin,threshold] of [['KISHU','0.0000000001'],['WKC','0.00000001'],['CREPE','0.000001']]){
   await add(page,coin,threshold);
   assert.deepEqual({coin:saved.at(-1).coin,threshold:saved.at(-1).threshold},{coin,threshold});
   assert.match(await page.locator('#wa-coin-note').innerText(),/indicative pool price in USD, checked about every 15 seconds/);
  }
  assert.equal(saved.length,4);assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),0);
  await page.locator('#wa-source-details summary').click();
  assert.match(await page.locator('#wa-sources').innerText(),/KISHU: Indicative Uniswap v2 KISHU\/WETH/);
  assert.match(await page.locator('#wa-sources').innerText(),/CREPE: Indicative PancakeSwap v2 CREPE\/WBNB/);
  unavailable=['KISHU'];
  await page.locator('#wa-refresh').click();await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
  await add(page,'KISHU','0.0000000002');assert.equal(saved.length,4);assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),1);
  assert.match(await page.locator('#wa-sources').innerText(),/KISHU: Indicative Uniswap v2 KISHU\/WETH.*Currently unavailable/);
  conflict=true;await add(page,'ETH','2000');assert.equal(saved.length,4);assert.match(await page.locator('#wa-message').innerText(),/latest list has been loaded/);
  await page.locator('#wa-save-rule').click();await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');assert.equal(saved.length,5);
  await page.locator('#wa-test').click();await page.getByText(/Test notification requested/).waitFor();assert.equal(testRequests,1);
  assert.match(await page.locator('#wa-test-help').innerText(),/does not open a separate message/);
  assert.equal(await page.locator('#wa-received').isVisible(),false,'requesting a test is not a receipt');
  const testPush={type:'wtct-price-alert',version:1,eventId:'qa-test-received',title:'Crypto-Watch test',body:'Phone alerts are connected to this browser.',url:SITE,observedAt:Date.now(),expiresAt:Date.now()+120000,expired:false};
  await page.evaluate(({message,site})=>window.__alertListeners.message({source:{scriptURL:site+'sw.js'},data:message}),{message:testPush,site:SITE});
  assert.equal(await page.locator('#wa-received').isVisible(),true);
  assert.equal(await page.locator('#wa-received-title').innerText(),'Crypto-Watch test');
  assert.match(await page.locator('#wa-received-body').innerText(),/Phone alerts are connected/);
  assert.match(await page.locator('#wa-received-time').innerText(),/does not confirm a lock-screen banner/);
  await page.locator('#wa-close').click();
  const foreground={type:'wtct-price-alert',version:1,eventId:'qa-foreground-1',title:'BTC price alert',body:'BTC crossed above US$100. Observed US$101 on Kraken BTC/USD.',url:SITE,observedAt:Date.now(),expiresAt:Date.now()+120000,expired:false};
  await page.evaluate(({message,site})=>window.__alertListeners.message({source:{scriptURL:site+'sw.js'},data:message}),{message:foreground,site:SITE});
  await page.locator('#wtct-alert-banner').waitFor({state:'visible'});
  assert.equal(await page.locator('#wa-banner-title').innerText(),'BTC price alert');
  assert.match(await page.locator('#wa-banner-body').innerText(),/US\$101/);
  await page.locator('#wa-banner-dismiss').click();
  await page.evaluate(({message,site})=>window.__alertListeners.message({source:{scriptURL:site+'sw.js'},data:message}),{message:foreground,site:SITE});
  assert.equal(await page.locator('#wtct-alert-banner').isVisible(),false,'a retried push must not repeat its foreground banner');
  await page.evaluate(message=>window.__alertListeners.message({source:{scriptURL:'https://jfaread.github.io/another-project/sw.js'},data:{...message,eventId:'qa-foreign'}}),foreground);
  assert.equal(await page.locator('#wtct-alert-banner').isVisible(),false,'a sibling project cannot raise this alert banner');
  await page.locator('#wtct-alerts-open').click();await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
  await page.locator('#wa-disconnect').click();await page.waitForFunction(()=>document.getElementById('wtct-alerts-dialog').getAttribute('aria-busy')==='false');
  assert(registered);assert.equal(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).auth.token,KEY),TOKEN);assert.equal(await page.evaluate(()=>window.__alertProbe.unsubscribes),0);
  await page.locator('#wa-disconnect').click();await page.locator('#wa-message').filter({hasText:/The server alert registration has been stopped/}).waitFor();
  assert(!registered);assert.equal(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).auth,KEY),null);assert.equal(await page.evaluate(()=>window.__alertProbe.unsubscribes),1);
  assert.equal(await page.locator('#wa-draft-rules .wa-rule').count(),1);
  assert(records.some(x=>x.path==='/v1/rules'&&x.method==='PUT'));
  await context.close();
  console.log('PASS: two-step permission, device registration, exact pool-token thresholds, indicative sources, temporarily unavailable-token draft, revision conflict, test request, foreground banner, duplicate suppression, failed opt-out recovery and successful deletion. All messaging is mocked.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
