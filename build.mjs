import './icons.mjs';
import { build } from 'esbuild';
import { cp, readFile, writeFile } from 'node:fs/promises';

function validarUrlSupabase(valor) {
  if (!valor || !valor.trim()) {
    throw Error('Configure SUPABASE_URL (ex.: https://abc123.supabase.co).');
  }
  let url;
  try {
    url = new URL(valor.trim());
  } catch {
    throw Error(`SUPABASE_URL inválida ("${valor}"): informe uma URL completa, ex.: https://abc123.supabase.co`);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw Error(`SUPABASE_URL deve usar https (http só é aceito em http://localhost ou http://127.0.0.1 para desenvolvimento). Recebido: "${valor}"`);
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw Error(`SUPABASE_URL deve ser apenas a origem do projeto, sem caminho nem barra final. Recebido: "${valor}"`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw Error(`SUPABASE_URL não deve conter credenciais, query ou hash. Recebido: "${valor}"`);
  }
  return url.origin; // normaliza: sem barra final e sem porta padrão
}

function validarChavePublicavel(valor) {
  if (!valor || !valor.trim()) {
    throw Error('Configure SUPABASE_PUBLISHABLE_KEY (chave pública do projeto Supabase).');
  }
  if (!valor.trim().startsWith('sb_publishable_')) {
    console.warn('[build] AVISO: SUPABASE_PUBLISHABLE_KEY não começa com "sb_publishable_" — seguindo o build mesmo assim.');
  }
  return valor.trim();
}

const supabaseUrl = validarUrlSupabase(process.env.SUPABASE_URL);
const supabaseKey = validarChavePublicavel(process.env.SUPABASE_PUBLISHABLE_KEY);
for (const file of ['style.css','manifest.webmanifest','sw.js']) await cp('web/'+file,'dist/'+file);
// CSP derivada do origin REAL (nuvem, self-hosted/domínio próprio ou localhost em dev).
const { host, protocol, hostname } = new URL(supabaseUrl);
const devLocal = protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
const connectSrc = ["'self'", supabaseUrl, `wss://${host}`];
if (devLocal) connectSrc.push('ws://localhost:*', 'ws://127.0.0.1:*', 'http://localhost:*', 'http://127.0.0.1:*');
// A meta CSP vale para o GitHub Pages (que não envia headers HTTP): além do
// connect-src exato do projeto, fecha objetos, base e formulários externos.
const policy = [
  "default-src 'self'",
  'connect-src ' + connectSrc.join(' '),
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');
const html = await readFile('web/index.html','utf8');
await writeFile('dist/index.html',html.replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="'+policy+'">')
  .replace('</head>', '<link rel="manifest" href="./manifest.webmanifest"><link rel="icon" href="./telinha.ico"><link rel="apple-touch-icon" href="./icon-192.png"></head>')
  .replace('<body>', '<body data-hosted>'));
await build({
  entryPoints:['web/app.js'], bundle:true, format:'esm', outfile:'dist/app.js', minify:true,
  define:{'process.env.SUPABASE_URL':JSON.stringify(supabaseUrl), 'process.env.SUPABASE_PUBLISHABLE_KEY':JSON.stringify(supabaseKey)}
});
