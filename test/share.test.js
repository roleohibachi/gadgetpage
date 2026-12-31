import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { File } from 'node:buffer'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'

test('share target stores FIT locally and redirects without network', async () => {
  const listeners = {}, entries = new Map()
  const cache = { put: async (key, value) => entries.set(key, value), match: async key => entries.get(key) }
  const self = { registration: { scope: 'https://example.test/gadgetpage/' }, addEventListener: (name, fn) => { listeners[name] = fn } }
  vm.runInNewContext(readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), {
    self, URL, Request, Response, File, crypto: webcrypto,
    caches: { open: async () => cache },
  })
  const fit = new File([readFileSync(new URL('../gp-test.fit', import.meta.url))], 'workout.fit')
  let result
  listeners.fetch({ request: { method: 'POST', url: 'https://example.test/gadgetpage/share', formData: async () => ({ get: () => fit }) }, respondWith: promise => { result = promise } })
  const response = await result
  assert.equal(response.status, 303)
  const id = new URL(response.headers.get('location')).searchParams.get('share')
  const stored = entries.get('https://example.test/gadgetpage/shared/' + id)
  assert.ok(stored)
  assert.equal(stored.headers.get('X-File-Name'), 'workout.fit')
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), readFileSync(new URL('../gp-test.fit', import.meta.url)))
})
