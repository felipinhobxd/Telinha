import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {database} from './db.mjs';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';

const origin = 'https://room.test';
const api = 'https://localtest.supabase.co';
execFileSync(process.execPath,['build.mjs'],{env:{...process.env,SUPABASE_URL:api,SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'}});
const {db,call}=await database();
const browser=await chromium.launch({channel:process.env.BROWSER || 'msedge',
  args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows']});
const pages=[];
let outage=false;
const failures=[];
const turns=[];
const headers={'access-control-allow-origin':origin,'access-control-allow-headers':'*','access-control-allow-methods':'GET,POST,OPTIONS'};
async function open(index,link=origin) {
  const uid=crypto.randomUUID();
  const context=await browser.newContext({serviceWorkers:'block'});
  await context.routeWebSocket('wss://localtest.supabase.co/**',ws=>ws.onMessage(()=>{}));
  await context.route(origin+'/**',async route=>{
    const path = new URL(route.request().url()).pathname;
    const file = path==='/' ? '/index.html' : path;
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
  await page.click('#start');
  return page;
}
try {
  const host=await open(0);
  await host.locator('#invite').waitFor();
  const link=await host.inputValue('#link');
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
  await new Promise(resolve=>setTimeout(resolve,48000));
  const after=await frames();
  assert(after.every((t,i)=>t>before[i]+20));
  outage=false;
  console.log('OK • 48 s sem sinalização');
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
