const cacheName = 'telinha-shell-v5';
// Caminhos relativos ao SW: funcionam em qualquer subcaminho (ex.: /Telinha/ no GitHub Pages).
const requiredShell = ['./', './app.js', './style.css'];
const optionalShell = ['./manifest.webmanifest', './icon-192.png', './icon-512.png', './telinha.ico'];
const shell = [...requiredShell, ...optionalShell];
const base = new URL(self.registration.scope);
const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
const relOf = url => {
  if (url.origin !== base.origin) return null;
  if (url.pathname === basePath) return './';
  if (!url.pathname.startsWith(basePath)) return null;
  return './' + url.pathname.slice(basePath.length);
};
const isShell = rel => rel !== null && shell.includes(rel);

async function cacheAsset(cache, entry) {
  const response = await fetch(new Request(entry, { cache: 'reload' }));
  if (!response.ok) throw new Error('HTTP ' + response.status + ' em ' + entry);
  await cache.put(entry, response);
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    try {
      // HTML, JavaScript e CSS formam a aplicação mínima: todos precisam estar prontos.
      await Promise.all(requiredShell.map(entry => cacheAsset(cache, entry)));
      // Manifesto e ícones são conveniência. Falha neles não deve impedir o uso do site.
      await Promise.allSettled(optionalShell.map(entry => cacheAsset(cache, entry)));
      await self.skipWaiting();
    } catch (error) {
      // Não deixe um cache parcial substituir uma versão instalada que ainda funciona.
      await caches.delete(cacheName);
      throw error;
    }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(clients.claim().then(() => caches.keys()).then(keys=>Promise.all(keys
    .filter(key=>key.startsWith('telinha-shell-') && key!==cacheName)
    .map(key=>caches.delete(key)))));
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const rel = relOf(url);
  if (event.request.method !== 'GET' || !isShell(rel)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    try {
      const response = await fetch(event.request);
      if (response.ok) await cache.put(rel, response.clone());
      return response;
    } catch {
      return await cache.match(rel) || Response.error();
    }
  })());
});
