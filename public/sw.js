// 有網路一律拿最新的，斷線才用上次的內容（只能看，不能改）。
const C = 'hk-trip-6';
const SHELL = ['/', '/style.css', '/app.js', '/logic.js', '/popular.js', '/vendor/leaflet.css', '/vendor/leaflet.js', '/vendor/sortable.js', '/icon.svg', '/app.webmanifest'];
self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (u.pathname.startsWith('/api/') && u.pathname !== '/api/state') return;
  e.respondWith(
    fetch(e.request).then(async r => {
      if (r.ok) {
        const k = r.clone();
        caches.open(C).then(c => c.put(e.request, k)).catch(() => {});
      } else if (u.pathname === '/api/state' && (r.status === 401 || r.status === 403)) {
        const c = await caches.open(C);
        await c.delete('/api/state');
      }
      return r;
    }).catch(async () => (await caches.match(e.request)) || Response.error())
  );
});
