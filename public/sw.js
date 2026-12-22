/* Lets the till open with no connection. The page and its code come from the network when there is one, so updates
   arrive straight away, and from the last copy when there is not. Business data under /api/ is never kept here. */
const CACHE = 'pos-1', SHELL = ['/', '/app.js', '/shared/industries.js', '/shared/fit.js', '/shared/money.js', '/html5-qrcode.min.js', '/fonts/inter/index.css', '/fonts/inter-tight/index.css'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || u.pathname === '/healthz') return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); } return r; })
    .catch(async () => await caches.match(e.request, { ignoreSearch: true }) || Response.error()));
});
