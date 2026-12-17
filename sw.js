// Дўкон ҳисоби — офлайн кеш
const CACHE = 'dokon-v6';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-180.png?v=3', './icon-192.png?v=3', './icon-512.png?v=3'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const clean = r => (r && r.redirected) ? r.blob().then(b => new Response(b, { status: r.status, statusText: r.statusText, headers: r.headers })) : r;
const put = (req, res) => { if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); } return res; };

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html')) {
      // Янгиланишлар тез келиши учун аввал интернетдан
      // Телефон хотирасидаги эски нусхани эмас, доим янгисини олади
      e.respondWith(fetch(req.url, { cache: 'no-store', credentials: 'same-origin' }).then(clean).then(r => put(req, r))
        .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')).then(r => r || caches.match('./'))));
    } else {
      e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => put(req, res))));
    }
  } else if (url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) {
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => put(req, res))));
  }
});
