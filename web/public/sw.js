// Lets a board open with no network. Board content itself lives in IndexedDB, not here.
const CACHE = 'mirro-1'
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url)
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return
  const page = e.request.mode === 'navigate', key = page ? '/' : e.request
  e.respondWith((async () => {
    const cache = await caches.open(CACHE)
    if (u.pathname.startsWith('/assets/')) { const hit = await cache.match(key); if (hit) return hit }
    try {
      const r = await fetch(e.request)
      if (r.ok) await cache.put(key, r.clone())
      return r
    } catch (err) { const hit = await cache.match(key); if (hit) return hit; throw err }
  })())
})
