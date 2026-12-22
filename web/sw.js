const cacheName = 'telinha-shell-v4';
// Caminhos relativos ao SW: funcionam em qualquer subcaminho (ex.: /Telinha/ no GitHub Pages).
const shell = ['./', './app.js', './style.css', './manifest.webmanifest', './icon-192.png', './icon-512.png', './telinha.ico'];
const base = new URL(self.registration.scope);
const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
const relOf = url => {
  if (url.origin !== base.origin) return null;
  if (url.pathname === basePath) return './';
  if (!url.pathname.startsWith(basePath)) return null;
  return './' + url.pathname.slice(basePath.length);
};
const isShell = rel => rel !== null && shell.includes(rel);
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    // allSettled: 404 em ícones (web/ cru sem build) não pode impedir a instalação do SW.
    await Promise.allSettled(shell.map(async entry => {
      const response = await fetch(new Request(entry, { cache: 'reload' }));
      if (!response.ok) throw new Error('HTTP ' + response.status + ' em ' + entry);
      await cache.put(entry, response);
    }));
    await self.skipWaiting();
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
