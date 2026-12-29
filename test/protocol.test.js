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
  assert.throws(() => validateFit(fit(4), 5), /workout/)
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
    await assert.rejects(session.upload(fit(4), progress), /workout/)
    assert.equal(mock.commands.includes(5005), false)
    await session.upload(fit(5), progress)
    assert.deepEqual(Uint8Array.from(mock.uploaded), fit(5))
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
for (const fault of ['full', 'wrong-offset'])
  test('stop on ' + fault + ' without replay', async () => {
    mock = watch(true, fault)
    const link = new Link(() => {}, assert.fail)
    await link.open(() => {})
    await assert.rejects(
      link.protocol.upload(fit(5), () => {}),
      /rejected|offset/,
    )
    assert.equal(
      mock.commands.filter((n) => n === 5004).length,
      fault === 'full' ? 0 : 1,
    )
    link.close()
  })

for (const rejected of [false, true])
  test('history query ' + (rejected ? 'unsupported' : 'chunked'), async () => {
    const decoder = new Decoder()
    const sent = []
    const g = new Garmin(
      false,
      async (packet) =>
        decoder.push(packet, (id, body) => {
          sent.push(id)
          if (id !== 5043) return
          assert.deepEqual(
            [...body.slice(14)],
            [218, 2, 6, 74, 4, 24, 64, 56, 0],
          )
          if (rejected) {
            g.receive(frame(5000, bytes(179, 19, 0)))
            g.receive(
              frame(
                5000,
                bytes(179, 19, 2, body.slice(0, 2), 0, 0, 0, 0, 1, 201),
              ),
            )
            return
          }
          const data = bytes(
            218,
            2,
            18,
            82,
            16,
            34,
            14,
            18,
            12,
            18,
            10,
            new TextEncoder().encode('FIT_TYPE_4'),
          )
          for (const offset of [0, 10]) {
            const part = offset ? data.slice(10) : data.slice(0, 10)
            g.receive(
              frame(
                5044,
                bytes(
                  body.slice(0, 2),
                  offset,
                  0,
                  0,
                  0,
                  data.length,
                  0,
                  0,
                  0,
                  part.length,
                  0,
                  0,
                  0,
                  part,
                ),
              ),
            )
          }
        }),
      () => {},
      assert.fail,
    )
    assert.match(
      await g.history(),
      rejected ? /does not recognize.*201/ : /1 identified activities/,
    )
    assert.deepEqual(sent, rejected ? [5043] : [5043, 5000, 5000])
  })
test('direct read skips a missing index and saves only a verified FIT activity', async () => {
  mock = watch(true, 'history')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const result = await link.protocol.previous(() => {})
  assert.equal(result.index, 40)
  assert.deepEqual(result.data, fit(4))
  assert.equal(mock.commands.filter((id) => id === 5002).length, 3)
  const resumed = await link.protocol.previous(() => {}, 40)
  assert.equal(resumed.index, 40)
  assert.equal(mock.commands.filter((id) => id === 5002).length, 5)
  assert.ok(!mock.commands.some((id) => [5003, 5005, 5006, 5008].includes(id)))
  link.close()
})
test('older reads only headers, skips sports and missing files, then downloads on demand', async () => {
  mock = watch(true, 'headers')
  const log = []
  const link = new Link((s) => log.push(s), assert.fail)
  await link.open(() => {})
  const session = link.protocol
  await session.list(() => {})
  assert.equal(mock.commands.filter((id) => id === 5002).length, 1)
  const { found, next } = await session.older(() => {})
  assert.deepEqual(
    found.map((x) => x.index),
    [41, 39],
  )
  assert.equal(next, 36)
  assert.equal(found[0].date.toISOString(), '2021-09-08T01:46:40.000Z')
  assert.equal(log.filter((s) => s.includes('watch reported 128 B')).length, 3)
  const data = await session.download(41, () => {})
  assert.equal(data.length, found[0].size)
  assert.ok(data.length > 128)
  link.close()
})
test('full size in status with partial payload keeps the session usable', async () => {
  mock = watch(true, 'total')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const { found } = await link.protocol.older(() => {})
  assert.deepEqual(found.map(item => item.index), [41, 39])
  assert.equal((await link.protocol.download(39, () => {})).length, found[1].size)
  link.close()
})
test('oversized payload aborts the scan', async () => {
  mock = watch(true, 'ignored')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  await assert.rejects(
    link.protocol.older(() => {}),
    /more than the requested header/,
  )
  assert.equal(mock.commands.filter((id) => id === 5002).length, 2)
  link.close()
})

test('Garmin SDK workout with uint8 file type transfers intact', async () => {
  const { readFileSync } = await import('node:fs')
  const workout = new Uint8Array(readFileSync(new URL('../gp-test.fit', import.meta.url)))
  mock = watch(true)
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  await link.protocol.upload(workout, () => {})
  assert.deepEqual(Uint8Array.from(mock.uploaded), workout)
  link.close()
})

test('legacy selection skips Multi-Link on a dual-service watch', async () => {
  mock = watch(false)
  const multi = watch(true)
  const legacyServices = mock.device.gatt.getPrimaryServices
  mock.device.gatt.getPrimaryServices = async () => [
    ...(await multi.device.gatt.getPrimaryServices()),
    ...(await legacyServices()),
  ]
  const link = new Link(() => {}, assert.fail)
  assert.equal(await link.open(() => {}, true), 'GFDI V1')
  assert.equal(multi.lengths.length, 0)
  assert.equal((await link.protocol.list(() => {}))[0].index, 42)
  link.close()
})

test('first successful session finishes setup once per watch until forgotten', async () => {
  const {forgetWatch, recentWatches} = await import('../js/ble.js')
  const saved = new Map()
  Object.defineProperty(globalThis, 'localStorage',{configurable:true,value:{
    setItem:(key,value)=>saved.set(key,value), removeItem:key=>saved.delete(key)
  }})
  try {
    for (const id of ['a','a','b','c','d']) {
      mock = watch(true)
      mock.device.id=id
      const known=recentWatches().some(item=>item.id===id)
      const link = new Link(() => {}, assert.fail)
      await link.open(() => {})
      assert.deepEqual(mock.events, known ? [8] : [8,4,0,14])
      link.close()
    }
    assert.deepEqual(recentWatches().map(d=>d.id), ['d','c','b'])
    assert.deepEqual(JSON.parse([...saved.values()][0]),recentWatches())
    for(const item of recentWatches())forgetWatch(item.id)
    assert.equal(saved.size,0)
  } finally {
    delete globalThis.localStorage
  }
})
test('a failed registration does not mark a watch as set up', async () => {
  const {recentWatches} = await import('../js/ble.js')
  mock=watch(true,'registration')
  mock.device.id='failed'
  const link=new Link(()=>{},()=>{})
  await assert.rejects(link.open(()=>{}), /registration failed/)
  assert.deepEqual(recentWatches(),[])
  link.close()
})

test('course upload uses type 128/6 and rejects mismatched files before creating a slot', async () => {
  const { readFileSync } = await import('node:fs')
  const course = new Uint8Array(readFileSync(new URL('../gp-course.fit', import.meta.url)))
  mock = watch(true, 'course')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const session = link.protocol
  const progress = () => {}
  await assert.rejects(session.upload(course, progress, 5), /workout/)
  await assert.rejects(session.upload(fit(5), progress, 6), /course/)
  await assert.rejects(session.upload(fit(4), progress, 6), /course/)
  assert.equal(mock.commands.includes(5005), false)
  await session.upload(course, progress, 6)
  assert.deepEqual(Uint8Array.from(mock.uploaded), course)
  link.close()
})

test('a workout slot in response to a course request stops the upload', async () => {
  mock = watch(true, 'wrong-type')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  await assert.rejects(link.protocol.upload(fit(6), () => {}, 6), /course slot/)
  assert.equal(mock.commands.includes(5003), false)
  link.close()
})
