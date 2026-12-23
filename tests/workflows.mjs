import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const build=(await readFile(path.join(root,'.github','workflows','build.yml'),'utf8')).replace(/\r\n/g,'\n');
const pages=(await readFile(path.join(root,'.github','workflows','pages.yml'),'utf8')).replace(/\r\n/g,'\n');
const security=(await readFile(path.join(root,'.github','workflows','security.yml'),'utf8')).replace(/\r\n/g,'\n');
const protection=await readFile(path.join(root,'.github','BRANCH_PROTECTION.md'),'utf8');
const dependabot=await readFile(path.join(root,'.github','dependabot.yml'),'utf8');

for(const [file,content] of [['build.yml',build],['pages.yml',pages],['security.yml',security]]) {
  const uses=[...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(match=>match[1]);
  assert.ok(uses.length>0,file+' precisa conter actions');
  for(const action of uses) {
    const ref=action.slice(action.lastIndexOf('@')+1);
    assert.match(ref,/^[a-f0-9]{40}$/i,file+' contém action sem SHA imutável: '+action);
  }
}
assert.match(build,/^  concurrency:\n/m,'CI precisa ter um job dedicado à concorrência real');
assert.match(build,/^concurrency:\n  group: \$\{\{ github\.workflow \}\}/m,'build deve cancelar execuções antigas da mesma PR');
assert.match(security,/^concurrency:\n  group: \$\{\{ github\.workflow \}\}/m,'segurança deve cancelar execuções antigas da mesma PR');
assert.match(build,/image: postgres:17\.4/,'o teste concorrente precisa usar PostgreSQL');
assert.match(build,/run: npm run test:concurrency/,'CI precisa executar o teste de concorrência');
const concurrencyTest=(await readFile(path.join(root,'tests','concurrency.sh'),'utf8')).replace(/\r\n/g,'\n');
assert.match(concurrencyTest,/pg_advisory_lock\(728194,20261223\)/,'teste concorrente precisa sincronizar a liberação das sessões');
assert.match(concurrencyTest,/pg_advisory_xact_lock_shared\(\$GATE_CLASS,\$GATE_OBJECT\)/,'cinco transações reais devem esperar pela mesma barreira');
assert.match(concurrencyTest,/NOT granted/,'teste precisa aguardar as cinco conexões estarem prontas antes de liberar a disputa');
assert.match(concurrencyTest,/INVALIDO-/,'PostgreSQL real precisa testar códigos de amizade inválidos');
assert.match(concurrencyTest,/11ª tentativa inválida/,'PostgreSQL real precisa bloquear a 11ª tentativa inválida');
assert.match(concurrencyTest,/Limite atingido\. Tente em um minuto\./,'teste real precisa confirmar que a quota foi persistida');
assert.match(build,/needs: \[rust, web, edge, concurrency\]/,'a compilação Windows precisa aguardar os testes de concorrência');
assert.match(pages,/^permissions:\n  contents: read\n/m,'permissões globais devem ser somente leitura');
assert.doesNotMatch(pages,/^  pages: write\s*$/m,'build não pode herdar pages:write');
assert.doesNotMatch(pages,/^  id-token: write\s*$/m,'build não pode herdar id-token:write');
assert.match(pages,/^  deploy:\n[\s\S]*?^    permissions:\n      contents: read\n      pages: write\n      id-token: write\n/m,'somente deploy recebe permissões do Pages');
for(const ecosystem of ['github-actions','npm','cargo']) {
  assert.ok(dependabot.includes('package-ecosystem: '+ecosystem),'Dependabot sem '+ecosystem);
}
assert.ok(dependabot.includes('directory: "/launcher"'),'Dependabot precisa monitorar o launcher Rust');
assert.match(security,/^  workflow-security:\n/m,'CI precisa auditar GitHub Actions com zizmor');
assert.match(security,/zizmor==1\.33\.1/,'zizmor deve usar versão fixa');
assert.match(security,/--gh-token "\$GITHUB_TOKEN"/,'zizmor deve executar auditorias online com token explícito');
assert.match(security,/--strict-collection --format=github --min-severity=medium/,'zizmor precisa falhar e emitir anotações para achados relevantes');
assert.match(security,/^  gitleaks:\n/m,'CI precisa procurar segredos no histórico');
assert.match(security,/GITLEAKS_ENABLE_COMMENTS: "false"/,'scanner não deve publicar comentários automaticamente');
assert.match(security,/^  dependency-audit:\n/m,'CI precisa auditar dependências já presentes');
assert.match(security,/npm audit --audit-level=high/,'CI precisa auditar dependências npm de produção e desenvolvimento');
assert.match(security,/cargo install cargo-audit --version 0\.23\.0 --locked/,'cargo-audit precisa ter versão fixa');
assert.match(security,/cargo audit --file Cargo\.lock/,'CI precisa auditar o servidor Rust');
assert.match(security,/cargo audit --file launcher\/Cargo\.lock/,'CI precisa auditar o launcher Rust');
assert.match(security,/^  codeql-js:\n/m,'CI precisa analisar JavaScript com CodeQL');
assert.match(security,/^  codeql-rust:\n/m,'CI precisa analisar Rust com CodeQL');
assert.match(security,/queries: security-extended/,'CodeQL precisa usar consultas de segurança ampliadas');
for(const [file,content] of [['build.yml',build],['pages.yml',pages],['security.yml',security]]) {
  const checkouts=[...content.matchAll(/^\s*- uses: actions\/checkout@[^\n]+\n([\s\S]{0,100})/gm)];
  assert.ok(checkouts.length>0,file+' precisa fazer checkout');
  for(const checkout of checkouts) assert.match(checkout[1],/persist-credentials: false/,file+' deve desativar persistência de credenciais');
  assert.doesNotMatch(content,/cache: npm|Swatinem\/rust-cache/,file+' não deve habilitar cache gravável em PR');
}
assert.match(protection,/dependency-audit[\s\S]*codeql-js[\s\S]*codeql-rust/,'proteção da main precisa incluir os novos checks');
assert.match(security,/^  schedule:\\n    - cron: '17 6 \\* \\* 1'/m,'auditorias de segurança precisam rodar semanalmente');
assert.match(pages,/^    outputs:\\n      page_url: \\$\\{\\{ steps\\.deployment\\.outputs\\.page_url \\}\\}/m,'deploy precisa exportar URL para o smoke test');
assert.match(pages,/^  smoke-test:\\n/m,'Pages precisa validar o site depois do deploy');
assert.match(pages,/^    needs: deploy$/m,'smoke test precisa aguardar o deploy');
for(const asset of ['app.js','style.css','manifest.webmanifest','sw.js','icon-192.png','icon-512.png','telinha.ico']) assert.ok(pages.includes(asset),'smoke test não verifica '+asset);
assert.match(security,/^  schedule:\n    - cron: '17 6 \\* \\* 1'/m,'auditorias de segurança precisam rodar semanalmente');
assert.match(pages,/^    outputs:\n      page_url: \\$\\{\\{ steps\\.deployment\\.outputs\\.page_url \\}\\}/m,'deploy precisa exportar URL para o smoke test');
assert.match(pages,/^  smoke-test:\n/m,'Pages precisa validar o site depois do deploy');
assert.match(pages,/^    needs: deploy$/m,'smoke test precisa aguardar o deploy');
for(const asset of ['app.js','style.css','manifest.webmanifest','sw.js','icon-192.png','icon-512.png','telinha.ico']) assert.ok(pages.includes(asset),'smoke test não verifica '+asset);
const packageJson=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
assert.match(packageJson.scripts.test,/tests\\/pwa\\.mjs/,'npm test precisa executar o teste PWA no navegador real');
console.log('OK • actions fixadas por SHA, CI de segurança, permissões mínimas e Dependabot ativo');
