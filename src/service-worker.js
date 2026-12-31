// SPDX-License-Identifier: AGPL-3.0-or-later
const scope = self.registration.scope
const prefix = 'gadgetpage-' + scope + '-'
const cacheName = prefix + revision
const assets = new Set(files.map(file => new URL(file, scope).href))
const index = new URL('index.html', scope).href
const shareCache = 'gadgetpage-shares-' + scope
const shareAction = new URL('share', scope).href

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName)
    await cache.addAll([...assets].map(url => new Request(url, { cache: 'reload' })))
  })())
})

// Let the current session finish before switching every module to a new build.
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(key => key.startsWith(prefix) && key !== cacheName)
      .map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method === 'POST' && request.url === shareAction) {
    event.respondWith((async () => {
      const destination = new URL('index.html', scope)
      try {
        const form = await request.formData()
        const shared = form.get('file')
        if (!(shared instanceof File) || shared.size === 0) throw new Error('missing')
        if (shared.size > 8 * 1024 * 1024) throw new Error('large')
        const id = crypto.randomUUID()
        const cache = await caches.open(shareCache)
        const key = new URL('shared/' + id, scope).href
        await cache.put(key, new Response(shared, { headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(shared.name),
        } }))
        destination.searchParams.set('share', id)
      } catch (error) {
        destination.searchParams.set('shareError', error.message === 'large' ? 'large' : 'failed')
      }
      return Response.redirect(destination.href, 303)
    })())
    return
  }
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  url.search = ''
  const key = url.href === scope ? index : url.href
  if (!assets.has(key)) return
  event.respondWith((async () => {
    const cache = await caches.open(cacheName)
    return (await cache.match(key)) || fetch(request)
  })())
})
