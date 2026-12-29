import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { watch, fit } from './watch.js'
import {
  bytes,
  crc,
  Decoder,
  frame,
  validateFit,
  activities,
} from '../js/wire.js'
import { Garmin } from '../js/garmin.js'
globalThis.crypto ??= webcrypto
let mock
Object.defineProperty(globalThis, 'navigator', {
  value: { bluetooth: { requestDevice: async () => mock.device } },
  configurable: true,
})
const { Link } = await import('../js/ble.js')
test('CRC and split, coalesced and corrupted COBS frames', () => {
  assert.equal(crc(new TextEncoder().encode('123456789')), 0xbb3d)
  const data = bytes(0, new Uint8Array(510).fill(7), 0, 0)
  const packet = frame(5004, data)
  const d = new Decoder()
  const got = []
  const receive = (id, b) => got.push([id, b])
  d.push(packet.slice(0, 40), receive)
  d.push(bytes(packet.slice(40), packet), receive)
  assert.deepEqual(got, [
    [5004, data],
    [5004, data],
  ])
  packet[20] ^= 1
  assert.throws(() => d.push(packet, receive), /CRC/)
  assert.throws(() => d.push(bytes(0, 4, 3, 0), receive), /COBS/)
})
test('FIT type, size and integrity checks', () => {
  const file = fit(5)
  file[16] ^= 1
  assert.throws(() => validateFit(file, 5), /CRC/)
  assert.throws(() => validateFit(file.slice(1), 5), /header/)
  assert.throws(() => activities(bytes(0)), /directory/)
})
for (const multi of [false, true])
  test('GATT session ' + (multi ? 'Multi-Link' : 'V1'), async () => {
    mock = watch(multi)
    const link = new Link(() => {}, assert.fail)
    assert.equal(await link.open(() => {}), multi ? 'Multi-Link' : 'GFDI V1')
    const session = link.protocol
    const progress = () => {}
    const rows = await session.list(progress)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].index, 42)
    assert.deepEqual(await session.download(42, progress), fit(4))
    assert.ok(Math.max(...mock.lengths) <= (multi ? 20 : 19))
    assert.ok(!mock.commands.some((id) => id === 5006 || id === 5008))
    link.close()
  })
test('reject damaged file before acknowledging', async () => {
  mock = watch(false, 'crc')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  await assert.rejects(
    link.protocol.list(() => {}),
    /CRC/,
  )
  assert.equal(mock.commands.at(-1), 5002)
  link.close()
})
test('disconnect interrupts handshake', async () => {
  const g = new Garmin(
    false,
    async () => {},
    () => {},
    assert.fail,
  )
  const handshake = g.start()
  g.stop()
  await assert.rejects(handshake, /Disconnected/)
})
test('interrupted listing can restart on a fresh connection', async () => {
  mock = watch(false, 'stall')
  const first = new Link(() => {}, assert.fail)
  await first.open(() => {})
  const task = first.protocol.list(() => {})
  await new Promise((resolve) => setImmediate(resolve))
  first.close()
  await assert.rejects(task, /Disconnected/)
  mock = watch(false)
  const retry = new Link(() => {}, assert.fail)
  await retry.open(() => {})
  assert.equal((await retry.protocol.list(() => {})).length, 1)
  retry.close()
})
