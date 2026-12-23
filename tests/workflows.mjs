import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const build=(await readFile(path.join(root,'.github','workflows','build.yml'),'utf8')).replace(/\r\n/g,'\n');
const pages=(await readFile(path.join(root,'.github','workflows','pages.yml'),'utf8')).replace(/\r\n/g,'\n');
const dependabot=await readFile(path.join(root,'.github','dependabot.yml'),'utf8');

for(const [file,content] of [['build.yml',build],['pages.yml',pages]]) {
  const uses=[...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(match=>match[1]);
  assert.ok(uses.length>0,file+' precisa conter actions');
  for(const action of uses) {
    const ref=action.slice(action.lastIndexOf('@')+1);
    assert.match(ref,/^[a-f0-9]{40}$/i,file+' contém action sem SHA imutável: '+action);
  }
}
assert.match(build,/^  concurrency:\n/m,'CI precisa ter um job dedicado à concorrência real');
assert.match(build,/image: postgres:17\\.4/,'o teste concorrente precisa usar PostgreSQL');
assert.match(build,/run: npm run test:concurrency/,'CI precisa executar o teste de concorrência');
assert.match(build,/needs: \\[rust, web, edge, concurrency\\]/,'a compilação Windows precisa aguardar os testes de concorrência');
assert.match(pages,/^permissions:\n  contents: read\n/m,'permissões globais devem ser somente leitura');
assert.doesNotMatch(pages,/^  pages: write\s*$/m,'build não pode herdar pages:write');
assert.doesNotMatch(pages,/^  id-token: write\s*$/m,'build não pode herdar id-token:write');
assert.match(pages,/^  deploy:\n[\s\S]*?^    permissions:\n      contents: read\n      pages: write\n      id-token: write\n/m,'somente deploy recebe permissões do Pages');
for(const ecosystem of ['github-actions','npm','cargo']) {
  assert.ok(dependabot.includes('package-ecosystem: '+ecosystem),'Dependabot sem '+ecosystem);
}
assert.ok(dependabot.includes('directory: "/launcher"'),'Dependabot precisa monitorar o launcher Rust');
console.log('OK • actions fixadas por SHA, permissões mínimas e Dependabot ativo');
