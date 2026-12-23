import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright-core';

const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const dist=path.join(root,'dist');
execFileSync(process.execPath,['build.mjs'],{
  cwd:root,
  env:{...process.env,SUPABASE_URL:'https://project-test.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_pwa_test'}
});

let offline=false;
let failAppJs=false;
let upgradedWorker=false;
let failedAppRequests=0;
let offlineRequests=0;
const mime={
  '.html':'text/html; charset=utf-8',
  '.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8',
  '.webmanifest':'application/manifest+json',
  '.png':'image/png',
  '.ico':'image/x-icon'
};
const workerPath=path.join(root,'web','sw.js');
const server=createServer(async(req,res)=>{
  const url=new URL(req.url||'/',`http://${req.headers.host}`);
  const pathname=decodeURIComponent(url.pathname);
  if(offline) {
    offlineRequests++;
    req.socket.destroy();
    return;
  }
  if(pathname==='/app.js'&&failAppJs) {
    failedAppRequests++;
    // Deixa os outros assets essenciais terminarem antes da falha que aborta a instalação.
    setTimeout(()=>{
      if(res.destroyed||res.writableEnded) return;
      res.writeHead(404,{'Cache-Control':'no-store'});
      res.end('simulated failed update');
    },250);
    return;
  }
  try {
    let body;
    if(pathname==='/sw.js'&&upgradedWorker) {
      body=(await readFile(workerPath,'utf8')).replace('telinha-shell-v5','telinha-shell-v6');
    } else {
      const relative=pathname==='/'?'index.html':pathname.substring(1);
      const file=path.resolve(dist,relative);
      if(file!==dist&&!file.startsWith(dist+path.sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      body=await readFile(file);
    }
    const extension=path.extname(pathname)||'.html';
    res.writeHead(200,{
      'Content-Type':mime[extension]||'application/octet-stream',
      'Cache-Control':'no-store',
      'Service-Worker-Allowed':'/'
    });
    res.end(body);
  } catch {
    res.writeHead(404,{'Cache-Control':'no-store'});
    res.end('not found');
  }
});

async function launchBrowser(){
  const env=process.env.BROWSER;
  const tries=env
    ?[{label:env,channel:env==='chromium'?undefined:env}]
    :[{label:'msedge',channel:'msedge'},{label:'chrome',channel:'chrome'}];
  let last;
  for(const item of tries) {
    try {
      return await chromium.launch({...item.channel?{channel:item.channel}:{},args:[
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows'
      ]});
    } catch(error) { last=error; }
  }
  const cause=String(last&&last.message||'').split(String.fromCharCode(10))[0];
  const hint=env==='chromium'
    ?'instale Chromium com `npx playwright install chromium`'
    :env
      ?`não foi possível abrir ${env} (${cause})`
      :`Edge/Chrome não encontrados (${cause}); instale um navegador ou use BROWSER=chromium`;
  throw new Error('Teste PWA precisa de um navegador real: '+hint+'.');
}

await new Promise((resolve,reject)=>{
  server.once('error',reject);
  server.listen(0,'127.0.0.1',resolve);
});
const address=server.address();
const origin=`http://127.0.0.1:${address.port}/`;
let browser;
let context;
try {
  browser=await launchBrowser();
  context=await browser.newContext({serviceWorkers:'allow'});
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  const initialResponse=await page.goto(origin,{waitUntil:'domcontentloaded'});
  assert.equal(initialResponse?.headers()['content-type']?.split(';')[0],'text/html','a raiz do servidor PWA precisa ser servida como HTML, nunca como download');
  await page.waitForFunction(()=>typeof window.__telinha?.applySignals==='function');
  await page.waitForFunction(()=>Boolean(navigator.serviceWorker?.controller));
  await page.waitForFunction(async()=>{
    const registration=await navigator.serviceWorker.getRegistration();
    return registration?.active?.state==='activated';
  });

  const installed=await page.evaluate(async()=>{
    const registration=await navigator.serviceWorker.ready;
    const cache=await caches.open('telinha-shell-v5');
    const required=['./','./app.js','./style.css'];
    const assets={};
    for(const key of required) {
      const response=await cache.match(key);
      assets[key]=response?.status??null;
    }
    return {
      scope:registration.scope,
      active:registration.active?.state,
      controlled:Boolean(navigator.serviceWorker.controller),
      cacheNames:await caches.keys(),
      assets
    };
  });
  assert.equal(installed.active,'activated');
  assert.equal(installed.controlled,true);
  for(const key of ['./','./app.js','./style.css']) assert.equal(installed.assets[key],200,'shell essencial ausente no cache: '+key);
  assert.ok(installed.cacheNames.includes('telinha-shell-v5'));
  console.log('OK • navegador real instalou e ativou o Service Worker com o shell essencial');

  offline=true;
  const offlineResponse=await page.reload({waitUntil:'domcontentloaded',timeout:15000});
  assert.equal(offlineResponse?.status(),200,'navegação offline deve ser atendida pelo cache');
  await page.waitForFunction(()=>typeof window.__telinha?.applySignals==='function');
  assert.ok(offlineRequests>0,'o navegador deve ter tentado a rede antes do fallback');
  const offlineShell=await page.evaluate(async()=>{
    const cache=await caches.open('telinha-shell-v5');
    const app=await cache.match('./app.js');
    const html=await cache.match('./');
    return {appStatus:app?.status,htmlStatus:html?.status,controller:Boolean(navigator.serviceWorker.controller)};
  });
  assert.deepEqual(offlineShell,{appStatus:200,htmlStatus:200,controller:true});
  offline=false;
  console.log('OK • recarga sem rede restaurou HTML e JavaScript do cache real');

  // Tenta instalar uma nova versão que falha ao baixar app.js. A versão ativa
  // anterior precisa continuar controlando a página e manter o shell funcional.
  const previousFailures=failedAppRequests;
  upgradedWorker=true;
  failAppJs=true;
  const updateState=await page.evaluate(async()=>{
    const registration=await navigator.serviceWorker.getRegistration();
    return await new Promise(resolve=>{
      let settled=false;
      const finish=value=>{
        if(settled) return;
        settled=true;
        resolve(value);
      };
      registration.addEventListener('updatefound',()=>{
        const worker=registration.installing;
        if(!worker) return finish('missing-installing-worker');
        worker.addEventListener('statechange',()=>{
          if(worker.state==='redundant') finish('redundant');
          else if(worker.state==='activated') finish('activated');
        });
      },{once:true});
      registration.update().catch(error=>finish('update-error:'+error.message));
      setTimeout(()=>finish('timeout'),15000);
    });
  });
  for(let i=0;i<100&&failedAppRequests===previousFailures;i++) {
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(failedAppRequests>previousFailures,'a instalação nova deveria tentar baixar app.js');
  assert.equal(updateState,'redundant','a versão quebrada deve ser descartada, não ativada');
  const afterFailedUpdate=await page.evaluate(async()=>{
    const registration=await navigator.serviceWorker.getRegistration();
    return {
      active:registration.active?.state,
      installing:registration.installing?.state??null,
      cacheNames:await caches.keys(),
      controlled:Boolean(navigator.serviceWorker.controller)
    };
  });
  assert.equal(afterFailedUpdate.active,'activated');
  assert.equal(afterFailedUpdate.installing,null);
  assert.equal(afterFailedUpdate.controlled,true);
  assert.ok(afterFailedUpdate.cacheNames.includes('telinha-shell-v5'));
  assert.ok(!afterFailedUpdate.cacheNames.includes('telinha-shell-v6'),'cache parcial da versão quebrada não pode permanecer');
  upgradedWorker=false;
  failAppJs=false;

  offline=true;
  const afterFailure=await page.reload({waitUntil:'domcontentloaded',timeout:15000});
  assert.equal(afterFailure?.status(),200,'versão anterior deve continuar funcionando offline');
  await page.waitForFunction(()=>typeof window.__telinha?.applySignals==='function');
  assert.deepEqual(pageErrors,[],'nenhum erro fatal de JavaScript durante o ciclo PWA');
  console.log('OK • atualização incompleta foi rejeitada e a versão anterior continuou funcional');
} finally {
  offline=false;
  failAppJs=false;
  upgradedWorker=false;
  if(context) await context.close().catch(()=>{});
  if(browser) await browser.close().catch(()=>{});
  await new Promise(resolve=>server.close(resolve));
}
