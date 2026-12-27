// MELCRABS service worker: reminder notifications + offline app shell.
const SHELL = 'mc-shell-v5';
const FILES = ['/', '/index.html', '/styles.css', '/app.js', '/icon-192.png', '/manifest.json'];
self.addEventListener('install', e => { e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== SHELL).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  // network first, cached shell when offline
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); if (r.ok && FILES.includes(u.pathname)) caches.open(SHELL).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request).then(r => r || caches.match('/index.html'))));
});
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch { d = { title: 'MELCRABS 🦀', body: 'Today’s scramble is ready!' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'MELCRABS 🦀', { body: d.body, icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/' }, tag: 'melcrabs-daily', renotify: true }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ('focus' in c) { c.navigate(url); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
