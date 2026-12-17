// Offline navigation has no account data. API requests and mutations are never intercepted.
const CACHE = 'synbeat-offline-v2'
const offlineUrl = new URL('offline.html', self.location.href).href
const appPath = new URL('./', self.location.href).pathname
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const response = await fetch(offlineUrl, { cache: 'reload', credentials: 'omit' })
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) throw Error('Offline page unavailable')
    await (await caches.open(CACHE)).put(offlineUrl, response)
  })())
})
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter(name => name.startsWith('synbeat-offline-') && name !== CACHE).map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || event.request.mode !== 'navigate' || url.origin !== self.location.origin ||
    (url.pathname !== appPath && url.pathname !== appPath + 'index.html')) return
  event.respondWith(fetch(event.request, { cache: 'no-store' }).catch(async () => {
    const fallback = await (await caches.open(CACHE)).match(offlineUrl)
    return fallback || new Response('网络暂时不可用，请恢复连接后重试。', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }))
})
