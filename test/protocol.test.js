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
  directoryFiles,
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
  assert.throws(() => directoryFiles(bytes(0)), /directory/)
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
  assert.equal(next, 0)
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
  assert.equal(mock.commands.filter((id) => id === 5002).length, 6)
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

test('GPX geometry encodes a validated FIT course with a UTF-8 name and metric length', async () => {
  const { encodeCourse } = await import('../js/course.js')
  const points = [{lat: 0, lon: 179.999, elevation: 0}, {lat: 0, lon: -179.999}]
  const result = await encodeCourse(points, 'Race 🏁 course test')
  assert.equal(result.name, 'Race 🏁 cours')
  assert.ok(Math.abs(result.meters - 222.39) < 0.1)
  validateFit(result.data, 6)
  await assert.rejects(encodeCourse([points[0],points[0]], 'Empty'), /length/)
})

test('cancel mid-block drains one frame, releases notifications and reconnects to the same watch', async () => {
  mock = watch(true, 'slow')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const { readFileSync } = await import('node:fs')
  const course = new Uint8Array(readFileSync(new URL('../gp-course.fit', import.meta.url)))
  const upload = assert.rejects(link.protocol.upload(course, () => {}, 6), /Cancelled/)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(mock.commands.includes(5003))
  await link.disconnect()
  await upload
  assert.equal(mock.uploaded.length, 19)
  assert.deepEqual(mock.lifecycle, ['close channel','stop notifications','disconnect'])
  assert.deepEqual(mock.events,[8])
  const next = new Link(() => {}, assert.fail)
  await next.open(() => {}, mock.device)
  assert.equal((await next.protocol.list(() => {}))[0].index,42)
  await next.disconnect()
})

import { coordinates, locations, readLocations, waypointGpx } from '../js/locations.js'

test('monitoring listings and chained FIT downloads stay separate from activities', async () => {
  mock = watch(true, 'monitor')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const session = link.protocol
  const p = () => {}
  assert.deepEqual((await session.list(p)).map(item => item.index), [42])
  const rows = await session.list(p, 32)
  assert.deepEqual(rows.map(item => item.kind), [32,28,15])
  for (const {index, kind} of rows)
    assert.deepEqual(await session.download(index, p, kind), bytes(fit(kind), fit(kind)))
  await assert.rejects(session.download(42, p, 32), /monitoring/)
  link.close()
})

test('locations use slot 128/8 and preserve signed coordinates and elevation', async () => {
  mock = watch(true, 'locations')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const { data } = locations([coordinates(' -45, +90 ', 'South'), {name:'Hill', lat:0, lon:-180, elevation:42}])
  assert.deepEqual(readLocations(data), [
    {name:'South', lat:-45, lon:90}, {name:'Hill', lat:0, lon:-180, elevation:42}
  ])
  await assert.rejects(link.protocol.upload(fit(6), () => {}, 8), /locations/)
  await link.protocol.upload(data, () => {}, 8)
  assert.deepEqual(Uint8Array.from(mock.uploaded), data)
  link.close()
})

test('location imports discard overwrite settings and reject invalid inputs', () => {
  const { data } = locations([coordinates('0,0', '')])
  const settings = data.indexOf(189, 54) + 6
  assert.equal(data[settings], 2)
  assert.equal(data[settings+1], 0)
  data[settings+1] = 1
  new DataView(data.buffer).setUint16(data.length-2, crc(data.slice(0,-2)), true)
  assert.equal(locations(readLocations(data)).data[settings+1], 0)
  for (const input of ['91,0', '2,-181', ' , ', '10,20,30', '0x1,1', 'NaN,0'])
    assert.throws(() => locations([coordinates(input,'')]))
  assert.throws(() => readLocations(fit(6)), /locations/)
  assert.throws(() => locations(readLocations(fit(8))), /No saved/)
})

test('workout, course and waypoint downloads follow the selected mode', async () => {
  mock = watch(true, 'files')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const session = link.protocol
  for (const mode of [5, 6, 8]) {
    const rows = await session.list(() => {}, mode)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].kind, mode)
    assert.deepEqual(await session.download(rows[0].index, () => {}, mode), fit(mode))
  }
  link.close()
})

test('empty modes scan around the last visible FIT index and continue backwards', async () => {
  mock = watch(true, 'hidden')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const session = link.protocol
  const p = () => {}
  for (const mode of [5, 6, 8, 32]) {
    const { recent, found, next } = await session.older(p, undefined, mode, 'initial')
    assert.equal(recent.length, 0)
    assert.equal(next, 40)
    assert.deepEqual(found.map(item => item.kind), mode === 32 ? [15, 28] : [mode])
    const item = found[0]
    assert.deepEqual(await session.download(item.index, p, item.kind), fit(item.kind))
  }
  const result = await session.older(p, 40, 32, 'manual')
  assert.deepEqual(result.found.map(item => item.kind), [32])
  assert.equal((await session.older(p, 2, 8)).next, 0)
  link.close()
})

test('scan checks the acknowledged slot and retries short waypoint headers', async () => {
  mock = watch(true, 'locations')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const session = link.protocol
  const p = () => {}
  const {data} = locations([coordinates('40.064,-82.347','Test')])
  await session.upload(data, p, 8)
  const {found} = await session.older(p, undefined, 8)
  assert.deepEqual(found.map(item => item.index), [22])
  assert.deepEqual(await session.download(22, p, 8), data)
  link.close()
})

test('empty list skips empty groups, stops on matches and bounds unsuccessful searches', async () => {
  mock = watch(true, 'hidden')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const session = link.protocol
  let checked = 0
  const p = n => checked = n
  const listed = await session.older(p, undefined, 4, 'initial')
  assert.equal(listed.recent.length, 1)
  assert.equal(checked, 0)
  const empty = await session.older(p, undefined, 5, 'initial')
  assert.equal(empty.found[0].index, 44)
  assert.equal(checked, 5)
  const gap = await session.older(p, 51, 5, 'manual')
  assert.equal(checked, 10)
  assert.equal(gap.found[0].index, 44)
  assert.equal(gap.next, 40)
  const none = await session.older(p, gap.next, 5, 'manual')
  assert.equal(checked, 20)
  assert.equal(none.next, 20)
  assert.equal(none.found.length, 0)
  link.close()
})

test('list all continues beyond matches and the normal cap through index one', async () => {
  mock = watch(true, 'hidden')
  const logs = []
  const link = new Link(line => logs.push(line), assert.fail)
  await link.open(() => {})
  const progress = []
  const result = await link.protocol.older((n,total) => progress.push([n,total]), 46, 8, 'all')
  assert.deepEqual(result.found.map(item => item.index), [46])
  assert.equal(result.next, 0)
  assert.deepEqual(progress.at(-1), [45,45])
  assert.ok(logs.some(line => line.includes('Skipped #45 FIT type 6')))
  assert.ok(logs.includes('Requesting header #1'))
  assert.ok(!logs.includes('Requesting header #0'))
  link.close()
})

test('list all fills gaps above the cursor and visits each unlisted index once', async () => {
  mock = watch(true, 'hidden')
  const logs = []
  const link = new Link(line => logs.push(line), assert.fail)
  await link.open(() => {})
  const checked = new Set()
  const session = link.protocol
  const first = await session.older(() => {}, undefined, 8, 'initial', checked)
  assert.equal(first.remaining, 40)
  const all = await session.older(() => {}, 12, 8, 'all', checked)
  assert.equal(all.remaining, 0)
  assert.equal(checked.size, 45)
  assert.equal(logs.filter(line => line.startsWith('Requesting header #')).length, 45)
  assert.ok(checked.has(1) && checked.has(40) && checked.has(46))
  assert.ok(!checked.has(42))
  link.close()
})

test('waypoint GPX exports one or all, escapes names and preserves small coordinates', () => {
  const points = [
    {name: 'A & <B>', lat: -0.000000084, lon: 1, elevation: -8.2},
    {name: 'Café', lat: 2, lon: -3},
  ]
  const xml = selection => new TextDecoder().decode(waypointGpx(selection))
  assert.match(xml(points), /lat="-0.000000084".*<ele>-8.2<\/ele><name>A &amp; &lt;B&gt;<\/name>/)
  assert.equal(xml(points).match(/<wpt /g).length, 2)
  assert.doesNotMatch(xml(points.slice(1)), /<ele>|&amp;/)
  assert.match(xml(points.slice(1)), /<name>Café<\/name>/)
  const decoded = readLocations(locations(points).data)
  assert.deepEqual(readLocations(locations([decoded[1]]).data), [decoded[1]])
})

test('more scans all 100 remaining indices but pages larger ranges', async () => {
  mock = watch(true, 'hidden')
  const link = new Link(() => {}, assert.fail)
  await link.open(() => {})
  const p = () => {}
  const large = await link.protocol.older(p, 102, 6)
  assert.equal(large.remaining, 81)
  const small = await link.protocol.older(p, 101, 6)
  assert.equal(small.remaining, 0)
  assert.equal(small.next, 0)
  assert.equal(small.found[0].index, 45)
  link.close()
})

for (const fault of ['920', '920-other']) test('waypoint hint verifies file type on ' + fault, async () => {
  mock = watch(true, fault)
  const logs = []
  const link = new Link(line => logs.push(line), assert.fail)
  await link.open(() => {})
  const result = await link.protocol.older(() => {}, undefined, 8, 'initial')
  const probes = logs.filter(line => line.startsWith('Requesting header'))
  assert.equal(probes[0], 'Requesting header #10')
  if (fault === '920') assert.equal(probes.length, 1)
  assert.equal(result.found[0].index, fault === '920' ? 10 : 45)
  link.close()
})

import { FitZip } from '../js/zip.js'
test('ZIP stores original bytes, standard CRC32 and a directory for every file', async () => {
  const zip = new FitZip()
  zip.add('a.fit', new TextEncoder().encode('123456789'), null)
  zip.add('b.fit', fit(4), null)
  const buf = Buffer.from(await zip.finish().arrayBuffer())
  assert.equal(buf.readUInt32LE(14), 0xcbf43926)
  assert.equal(buf.readUInt16LE(buf.length - 12), 2)
  const directory = buf.readUInt32LE(buf.length - 6)
  assert.equal(buf.readUInt32LE(directory), 0x02014b50)
  const second = buf.readUInt32LE(directory + 51 + 42)
  assert.equal(buf.readUInt32LE(second), 0x04034b50)
  assert.deepEqual(Uint8Array.from(buf.subarray(second + 35, directory)), fit(4))
})
