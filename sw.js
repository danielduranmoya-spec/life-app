// Caché sencilla: la app abre aunque no haya conexión (los iconos de unpkg se guardan tras la primera carga).
// IMPORTANTE: cambia el número de C en cada actualización para que los móviles reciban la versión nueva.
const C = 'life-v12';
const BASE = ['./', 'index.html', 'sync.js', 'sync-config.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(BASE))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  // Firebase (cuenta y datos) siempre va a la red: nunca se guarda en caché
  if (/googleapis\.com/.test(new URL(e.request.url).hostname)) return;
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { if (r.ok && (r.type === 'basic' || r.type === 'cors')) { const cp = r.clone(); caches.open(C).then((c) => c.put(e.request, cp)); } return r; }).catch(() => caches.match('index.html'))));
});
