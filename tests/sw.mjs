import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const source=await readFile(path.join(root,'web','sw.js'),'utf8');
const scope='https://example.test/Telinha/';

async function harness({failedPaths=[]}={}) {
  const listeners={};
  const stores=new Map([['telinha-shell-v4',new Map([['./','old-shell']])]]);
  let skipWaiting=0;
  const cacheApi={
    async open(name) {
      if(!stores.has(name)) stores.set(name,new Map());
      const store=stores.get(name);
      return {
        async put(key,value){store.set(key,value);},
        async match(key){return store.get(key);},
      };
    },
    async delete(name){return stores.delete(name);},
    async keys(){return [...stores.keys()];},
  };
  class ScopedRequest extends Request {
    constructor(input,init){super(new URL(String(input),scope).href,init);}
  }
  const fetchStub=async input=>{
    const req=input instanceof Request?input:new ScopedRequest(input);
    const url=new URL(req.url);
    const relative=url.pathname===new URL(scope).pathname?'./':'./'+url.pathname.slice(new URL(scope).pathname.length);
    if(failedPaths.includes(relative)) return new Response('missing',{status:404});
    return new Response('asset:'+relative,{status:200});
  };
  const self={
    registration:{scope},
    addEventListener(name,handler){listeners[name]=handler;},
    async skipWaiting(){skipWaiting++;},
  };
  vm.runInNewContext(source,{self,caches:cacheApi,clients:{claim:async()=>{}},fetch:fetchStub,Request:ScopedRequest,Response,URL});
  return {listeners,stores,get skipWaiting(){return skipWaiting;}};
}

async function install(h) {
  let pending;
  h.listeners.install({waitUntil(promise){pending=promise;}});
  assert.ok(pending,'install deve registrar waitUntil');
  return pending;
}

{
  const h=await harness({failedPaths:['./icon-192.png','./telinha.ico']});
  await install(h);
  assert.equal(h.skipWaiting,1,'falha em ícones opcionais não bloqueia instalação');
  const cache=h.stores.get('telinha-shell-v5');
  for(const required of ['./','./app.js','./style.css']) {
    assert.ok(cache.has(required),'shell essencial precisa estar em cache: '+required);
  }
  assert.equal(h.stores.get('telinha-shell-v4').get('./'),'old-shell','cache anterior só é removido na ativação');
}

{
  const h=await harness({failedPaths:['./app.js']});
  await assert.rejects(install(h),/HTTP 404 em \.\/app\.js/);
  assert.equal(h.skipWaiting,0,'não ativa com app.js ausente');
  assert.equal(h.stores.has('telinha-shell-v5'),false,'remove cache parcial da instalação falha');
  assert.equal(h.stores.get('telinha-shell-v4').get('./'),'old-shell','preserva a versão anterior');
}

{
  const h=await harness();
  await install(h);
  let responsePromise;
  h.listeners.fetch({
    request:new Request('https://example.test/Telinha/app.js'),
    respondWith(promise){responsePromise=promise;},
  });
  assert.ok(responsePromise,'asset da aplicação deve ser interceptado');
  const response=await responsePromise;
  assert.equal(response.status,200,'resposta de rede válida');
  let ignored=false;
  h.listeners.fetch({
    request:new Request('https://example.test/fora/app.js'),
    respondWith(){ignored=true;},
  });
  assert.equal(ignored,false,'não intercepta caminhos fora do escopo');
}

console.log('OK • Service Worker: shell essencial atômico, opcionais resilientes e rollback seguro');
