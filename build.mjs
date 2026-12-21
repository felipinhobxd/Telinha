import { build } from 'esbuild';
import { cp, readFile, writeFile } from 'node:fs/promises';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_PUBLISHABLE_KEY;
if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !/^sb_publishable_[\w-]+$/.test(key)) {
  throw Error('Configure SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY.');
}
await cp('web', 'dist', {recursive:true});
const policy = "connect-src 'self' " + url + ' ' + url.replace('https:', 'wss:');
const html = await readFile('web/index.html','utf8');
await writeFile('dist/index.html',html.replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="'+policy+'">')
  .replace('<body>', '<body data-hosted>'));
await build({
  entryPoints:['web/app.js'], bundle:true, format:'esm', outfile:'dist/app.js', minify:true,
  define:{'process.env.SUPABASE_URL':JSON.stringify(url), 'process.env.SUPABASE_PUBLISHABLE_KEY':JSON.stringify(key)}
});
