import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {database} from './db.mjs';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';

const origin = 'https://room.test';
// O site é servido no subcaminho /Telinha/ para reproduzir o GitHub Pages de projeto.
const base = origin + '/Telinha/';
const api = 'https://localtest.supabase.co';
execFileSync(process.execPath,['build.mjs'],{env:{...process.env,SUPABASE_URL:api,SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'}});
const {db,call}=await database();
// Seleção de navegador: BROWSER no env tem prioridade (valores de channel do
// Playwright; 'chromium' usa o navegador embutido). Sem env, autodetecta:
// msedge → chrome → erro claro com instrução de instalação.
const browserArgs=['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows'];
async function launchBrowser(){
  const env=process.env.BROWSER;
  const tries=env
    ?[{label:env,channel:env==='chromium'?undefined:env}]
    :[{label:'msedge',channel:'msedge'},{label:'chrome',channel:'chrome'}];
  let last;
  for(const t of tries){
    try{
      return await chromium.launch({...t.channel?{channel:t.channel}:{},args:browserArgs});
    }catch(e){last=e;}
  }
  const cause=String(last&&last.message||'').split('\n')[0];
  const hint=env==='chromium'
    ?'o chromium do Playwright não está instalado — rode `npx playwright install chromium`'
    :env
      ?`o navegador "${env}" não abriu (${cause}) — instale-o ou rode \`npx playwright install chromium\` e use BROWSER=chromium`
      :`Edge e Chrome não encontrados (${cause}) — instale um deles, ou rode \`npx playwright install chromium\` e use BROWSER=chromium`;
  throw new Error('Nenhum navegador disponível para os testes: '+hint+'.');
}
const browser=await launchBrowser();
// Janela de outage do teste de resiliência: ~48 s por padrão, ajustável via TEST_TIMEOUT (ms).
const outageMs=Math.max(1000,Number(process.env.TEST_TIMEOUT)||48000);
const pages=[];
let outage=false;
const failures=[];
const turns=[];
const headers={'access-control-allow-origin':origin,'access-control-allow-headers':'*','access-control-allow-methods':'GET,POST,OPTIONS'};
async function open(index,link=base) {
  const uid=crypto.randomUUID();
  const context=await browser.newContext({serviceWorkers:'block'});
  await context.routeWebSocket('wss://localtest.supabase.co/**',ws=>ws.onMessage(()=>{}));
  await context.route(origin+'/**',async route=>{
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/Telinha/')) return route.fulfill({status:404});
    const relative = path.slice('/Telinha'.length);
    const file = relative==='/' ? '/index.html' : relative;
    try {
      await route.fulfill({body:await readFile('dist'+file),contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'});
    } catch {await route.fulfill({status:404});}
  });
  await context.route(api+'/**',async route=>{
    const req=route.request();
    const path=new URL(req.url()).pathname;
    const reply=(json,status=200)=>route.fulfill({headers,status,json});
    if(req.method()==='OPTIONS') return reply({});
    if(path.endsWith('/signup')) return reply({user:{id:uid,is_anonymous:true},access_token:'testtoken',token_type:'bearer',refresh_token:'test',expires_in:3600});
    if(path.endsWith('/turn')) {
      turns.push(index);
      return reply({iceServers:[]});
    }
    if(path.endsWith('/telinha_room')) {
      const {op,args}=req.postDataJSON();
      if(outage && op==='state') return reply({message:'offline'},503);
      try {
        const result=await call(uid,op,args);
        return reply(result);
      } catch(e) {return reply({message:e.message},400);}
    }
    return reply({},404);
  });
  const page=await context.newPage();
  page.setDefaultTimeout(16000);
  pages.push(page);
  page.on('pageerror',e=>failures.push(e.message));
  await page.addInitScript(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=640;
    canvas.height=360;
    const ctx=canvas.getContext('2d');
    let x=0;
    navigator.mediaDevices.getDisplayMedia=async ()=>{
      setInterval(()=>{ctx.fillStyle='purple';ctx.fillRect(0,0,640,360);ctx.fillStyle='white';ctx.fillRect(x++%620,0,20,20);},40);
      return canvas.captureStream(25);
    };
  });
  await page.goto(link);
  await page.fill('#nickname','Pessoa '+index);
  await page.click('#profile button');
  await page.locator('#social').waitFor({state:'hidden'});
  await page.locator('#start:enabled').waitFor();
  if (link !== base) assert.equal(await page.textContent('#start'), 'Entrar na transmissão');
  await page.click('#start');
  return page;
}
try {
  const host=await open(0);
  await host.locator('#invite').waitFor();
  const link=await host.inputValue('#link');
  assert(link.startsWith(base+'#sala='), 'convite deve preservar o subcaminho do Pages: '+link);
  const viewers=[];
  for(let i=1;i<=5;i++){
    const p=await open(i,link);
    viewers.push(p);
    const row=host.locator('.person').filter({hasText:'Pessoa '+i});
    await row.waitFor();
    assert(!turns.includes(i));
    await row.getByText('Aprovar').click();
    if(i<=4) await p.waitForFunction(()=>document.querySelector('video').videoWidth>0);
    else {
      await host.getByText(/já tem quatro/).waitFor();
      await row.getByText('Recusar').click();
      await p.getByText('Entrada recusada.').waitFor();
      assert(!turns.includes(i));
    }
  }
  console.log('OK • aprovação, 4 vídeos, 5º recusado, TURN restrito');
  outage=true;
  const frames=()=>Promise.all([host,...viewers.slice(0,4)].map(p=>p.evaluate(()=>document.querySelector('video').currentTime)));
  const before=await frames();
  await new Promise(resolve=>setTimeout(resolve,outageMs));
  const after=await frames();
  assert(after.every((t,i)=>t>before[i]+20));
  outage=false;
  console.log('OK • 48 s sem sinalização');
  outage=true;
  await new Promise(resolve=>setTimeout(resolve,3000));
  outage=false;
  const recoverFrames=await frames();
  await new Promise(resolve=>setTimeout(resolve,4000));
  const revived=await frames();
  assert(revived.every((t,i)=>t>recoverFrames[i]+2));
  console.log('OK • sinalização volta após queda breve da API');
  const behaviour=await host.evaluate(async () => {
    const {applySignals,autoStep,connectionLabel}=window.__telinha;
    const fresh=()=>({offset:0,seen:new Map(),failures:0});
    const ice=n=>({type:'ice',data:{candidate:'c'+n}});
    const results={};
    {
      const conn=fresh(); let calls=0;
      const accept=async()=>{calls++;};
      await applySignals(conn,[ice(1),ice(2),ice(3)],accept);
      await applySignals(conn,[ice(1)],accept);
      results.delivery={offset:conn.offset,calls};
    }
    {
      const conn=fresh(); let calls=0;
      const accept=async()=>{calls++; if(calls===1) throw new Error('quebra');};
      await applySignals(conn,[ice(1),ice(2)],accept);
      const heldOffset=conn.offset;
      await applySignals(conn,[ice(1),ice(2)],accept);
      results.retry={heldOffset,offset:conn.offset,calls};
    }
    {
      const conn=fresh(); let attempts=0;
      const accept=async()=>{attempts++; throw new Error('sempre quebra');};
      let poison=false;
      for(let i=0;i<3 && !poison;i++) poison=await applySignals(conn,[ice(1),ice(2)],accept);
      results.poison={offset:conn.offset,poison,attempts};
    }
    {
      let state=autoStep({loss:0.2,rtt:0.4},{level:0});
      state=autoStep({loss:0.2,rtt:0.4},state);
      const down=state.level;
      for(let i=0;i<6;i++) state=autoStep({loss:0,rtt:0.02},state);
      results.adaptive={down:down,up:state.level,label:connectionLabel({loss:0.2,rtt:0.05})};
    }
    return results;
  });
  assert.equal(behaviour.delivery.offset,4);
  assert.equal(behaviour.delivery.calls,3,'duplicata não é reaplicada');
  assert.equal(behaviour.retry.heldOffset,0,'falha não avança o offset');
  assert.equal(behaviour.retry.offset,2,'sinal falho é re-tentado e aplicado');
  assert.equal(behaviour.retry.calls,3);
  assert.equal(behaviour.poison.offset,1,'sinal quebrado é descartado após 3 tentativas');
  assert.equal(behaviour.poison.poison,true);
  assert.equal(behaviour.poison.attempts,3);
  assert.equal(behaviour.adaptive.down,1,'dois ciclos ruins rebaixam um nível');
  assert.equal(behaviour.adaptive.up,0,'30 s estáveis sobem de volta');
  assert.equal(behaviour.adaptive.label,'Instável');
  console.log('OK • sinalização re-tenta sem duplicar, descarta sinal quebrado e adapta com histerese');
  const first=viewers[0];
  let dialog=false;
  first.once('dialog',async d=>{dialog=d.type()==='beforeunload';await d.accept()});
  await first.reload();
  assert(dialog);
  await first.locator('#start:enabled').waitFor();
  await first.click('#start');
  const row=host.locator('.person').filter({hasText:'Pessoa 1'});
  await row.getByText('Aprovar').click();
  await first.waitForFunction(()=>document.querySelector('video').videoWidth>0);
  await row.getByText('Expulsar').click();
  await first.locator('#start').waitFor();
  assert.deepEqual(failures,[]);
  console.log('OK • recarga confirmada, nova aprovação e expulsão');
} catch(e) {
  for (const page of pages) console.error(await page.locator('body').innerText({timeout:1000}).catch(()=>''));
  console.error(failures);
  throw e;
} finally {await browser.close();await db.close()}
