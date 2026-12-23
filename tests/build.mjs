import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const node=process.execPath;
function runBuild(env) {
  return spawnSync(node,['build.mjs'],{cwd:root,env:{...process.env,...env},encoding:'utf8'});
}
const good={SUPABASE_URL:'https://project-test.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test_key'};
const valid=runBuild(good);
assert.equal(valid.status,0,'build hospedado falhou: '+valid.stderr);
const html=await readFile(path.join(root,'dist','index.html'),'utf8');
const csp=html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
assert.ok(csp,'CSP meta tag ausente no HTML');
for(const directive of ["default-src 'self'","object-src 'none'","base-uri 'none'","form-action 'self'"]) {
  assert.ok(csp[1].includes(directive),'CSP sem '+directive);
}
assert.ok(csp[1].includes('https://project-test.supabase.co'));
assert.ok(csp[1].includes('wss://project-test.supabase.co'));
assert.match(html,/<body[^>]*data-hosted/);
assert.match(html,/href="\.\//);
const app=await readFile(path.join(root,'dist','app.js'),'utf8');
assert.ok(app.includes('sb_publishable_test_key'),'chave pública de build não foi injetada');
assert.ok(app.includes('https://project-test.supabase.co'),'URL Supabase não foi injetada');
for(const asset of ['style.css','manifest.webmanifest','sw.js','telinha.ico','icon-192.png']) {
  await readFile(path.join(root,'dist',asset));
}
console.log('OK • build hospedado, CSP, caminhos relativos, PWA e assets');

const local=runBuild({SUPABASE_URL:'http://localhost:54321',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_local'});
assert.equal(local.status,0,'build localhost deve ser permitido: '+local.stderr);
const localHtml=await readFile(path.join(root,'dist','index.html'),'utf8');
assert.match(localHtml,/ws:\/\/localhost:\*/);
console.log('OK • build local HTTP limitado a localhost');

const invalid=[
  [{SUPABASE_URL:'',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},'Configure SUPABASE_URL'],
  [{SUPABASE_URL:'https://project.supabase.co',SUPABASE_PUBLISHABLE_KEY:''},'Configure SUPABASE_PUBLISHABLE_KEY'],
  [{SUPABASE_URL:'http://example.com',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},'deve usar https'],
  [{SUPABASE_URL:'ftp://project.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},'deve usar https'],
  [{SUPABASE_URL:'https://project.supabase.co/path',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},'sem caminho'],
  [{SUPABASE_URL:'https://user:pass@project.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},'não deve conter credenciais'],
  [{SUPABASE_URL:'https://project.supabase.co?token=x',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},'não deve conter credenciais'],
];
for(const [env,message] of invalid) {
  const result=runBuild(env);
  assert.notEqual(result.status,0,'build aceitou configuração inválida: '+JSON.stringify(env));
  assert.ok((result.stderr+result.stdout).includes(message),'mensagem inesperada para '+JSON.stringify(env)+': '+result.stderr+result.stdout);
}
console.log('OK • sete configurações inválidas do Supabase são rejeitadas');
