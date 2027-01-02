const CACHE = 'fawzy-laptop-system-v16';
const ASSETS = ['./', './index.html', './styles.css', './cloud-config.js', './app.js', './manifest.webmanifest'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  // لا نتدخل أبدًا في طلبات خارجية: Firebase SDK من gstatic، وFirestore/Auth من Google.
  if (url.origin !== self.location.origin) return;
  // الشبكة أولًا حتى تصل أي نسخة جديدة فورًا، والكاش بديل عند انقطاع النت فقط.
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match(e.request).then((hit) => {
      if (hit) return hit;
      if (e.request.mode === 'navigate') return caches.match('./index.html');
      return Response.error();
    }))
  );
});
