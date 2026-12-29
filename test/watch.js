// In-memory GATT peripheral for Node and browser tests.
import { bytes, crc, Decoder, frame, int, short, u16, u32 } from '../js/wire.js'

export function fit(kind) {
  const records = bytes(0x40, 0, 0, 0, 0, 2, 1, 2, 0x84, 0, 1, 0, 0, 1, 0, kind)
  const data = bytes(
    12,
    16,
    u16(100),
    u32(records.length),
    0x2e,
    70,
    73,
    84,
    records,
  )
  return bytes(data, u16(crc(data)))
}
export function watch(multi = false, fault = '') {
  const decoder = new Decoder(),
    activity = fit(4),
    uploaded = [],
    commands = [],
    events = [],
    lengths = []
  const directory = bytes(
    u16(42),
    128,
    4,
    u32(0),
    u32(activity.length),
    u32(100),
    ['monitor', 'files'].includes(fault) ? bytes(...(fault === 'monitor' ? [15,28,32] : [5,6,8]).map(kind =>
      bytes(u16(100 + kind), 128, kind, u32(0), u32((fault === 'monitor' ? 2 : 1) * activity.length), u32(kind))
    )) : new Uint8Array(16),
  )
  const device = new EventTarget(),
    rx = new EventTarget()
  const notify = (b) => {
    rx.value = new DataView(b.buffer, b.byteOffset, b.length)
    rx.dispatchEvent(new Event('characteristicvaluechanged'))
  }
  const send = (id, b) => {
    const data = frame(id, b)
    for (let i = 0; i < data.length; i += 9) {
      const frag = data.subarray(i, i + 9)
      notify(multi ? bytes(7, frag) : frag)
    }
  }
  function hello() {
    send(5024, bytes(u16(150), u16(fault.startsWith('920') ? 1765 : 123), u32(0), u16(456), u16(32), 0, 0, 0))
    send(5101, bytes(1, u32(1)))
    send(5050, bytes(1, 9))
  }
  let file, offset, sum
  function chunk() {
    if (offset === file.length) return
    const part = file.subarray(offset, offset + 12)
    sum = crc(part, sum)
    send(5004, bytes(0, u16(sum + Number(fault === 'crc')), u32(offset), part))
    offset += part.length
  }
  function handle(id, b) {
    commands.push(id)
    if (id === 5030) events.push(b[0])
    const reply = (...data) => send(5000, bytes(u16(id), 0, ...data))
    if (id === 5000 && short(b) === 5004) {
      if (b[3] === 2) return
      if (int(b, 4) !== offset) throw Error('Bad ack')
      chunk()
    }
    if (id === 5007) {
      if (b.length !== 1 || ![0, 1, 2, 3].includes(b[0]))
        throw Error('Invalid file filter')
      reply(0)
    }
    if (id === 5031) reply(2, 128, 4, 0, 128, 5, 0)
    if (id === 5002) {
      if (!commands.includes(5007)) throw Error('Missing file filter')
      if (fault === 'stall') return
      if (b.length !== 14 || b[6] !== 1) throw Error('Invalid download request')
      if (fault === 'history' && short(b) === 41) return reply(1, u32(0))
      file =
        short(b) === 42 || (fault === 'history' && short(b) === 40)
          ? activity
          : directory
      if (fault.startsWith('920') && short(b)) {
        if (short(b) === 10) file = fit(fault === '920' ? 8 : 4)
        else if (short(b) === 45) file = fit(8)
        else return reply(1, u32(0))
      }
      if (fault === 'hidden' && short(b)) {
        const kinds = { 46: 8, 45: 6, 44: 5, 43: 15, 41: 28, 40: 32 }
        if (!kinds[short(b)]) return reply(1, u32(0))
        file = fit(kinds[short(b)])
      }
      if (fault === 'locations' && short(b)) {
        if (short(b) !== 22) return reply(1, u32(0))
        file = Uint8Array.from(uploaded)
        if (int(b, 9) > file.length) return reply(6, u32(0))
        if (int(b, 9)) file = file.slice(0, int(b, 9))
      }
      if (fault === 'files' && short(b) > 100) file = fit(short(b) - 100)
      if (fault === 'monitor' && short(b) > 100) {
        const stream = fit(short(b) - 100)
        file = bytes(stream, stream)
      }
      if (fault === 'partial' && short(b) === 39 && !int(b, 9)) return reply(1, u32(0))
      if (['headers', 'total', 'ignored', 'partial'].includes(fault) && short(b) !== 0 && short(b) !== 42) {
        if (![41, 40, 39].includes(short(b))) return reply(1, u32(0))
        const payload = bytes(
          64,
          0,
          0,
          0,
          0,
          2,
          0,
          1,
          0,
          4,
          4,
          134,
          0,
          short(b) === 40 ? 3 : 4,
          u32(1000000000),
          new Uint8Array(200),
        )
        const data = bytes(
          12,
          16,
          100,
          0,
          u32(payload.length),
          46,
          70,
          73,
          84,
          payload,
        )
        file = bytes(data, u16(crc(data)))
        const limit = int(b, 9)
        if (limit && fault === 'total') {
          offset = sum = 0
          reply(0, u32(file.length))
          file = file.slice(0, limit)
          return chunk()
        }
        if (limit && fault !== 'ignored') file = file.slice(0, limit)
      }
      
      offset = sum = 0
      reply(0, u32(file.length))
      chunk()
    }
    if (id === 5005) {
      if (fault === 'full') return reply(2, u16(0), 128, 5, u16(0))
      if (b[4] !== 128 || b[5] !== (fault === 'locations' ? 8 : ['course', 'wrong-type', 'slow'].includes(fault) ? 6 : 5) || b.length !== 22)
        throw Error('Invalid create')
      reply(0, u16(22), 128, fault === 'wrong-type' ? 5 : b[5], u16(1))
    }
    if (id === 5003) {
      if (short(b) !== 22) throw Error('Wrong index')
      reply(0, u32(0), u32(4096), u16(0))
    }
    if (id === 5004) {
      if (int(b, 3) !== uploaded.length || b.length > 26)
        throw Error('Invalid offset or chunk')
      uploaded.push(...b.subarray(7))
      if (crc(uploaded) !== short(b, 1)) throw Error('Bad running CRC')
      reply(0, u32(uploaded.length + Number(fault === 'wrong-offset')))
    }
  }
  const lifecycle = []
  let writing = false
  async function write(b) {
    if (writing) throw Error('Concurrent write')
    writing = true
    await Promise.resolve()
    lengths.push(b.length)
    if (fault === 'slow' && commands.includes(5003))
      await new Promise(resolve => setTimeout(resolve, 5))
    if (multi && !b[0]) {
      if (b[1] === 2) {
        if (short(b, 10) !== 1 || b[12] !== 7) throw Error('Wrong channel')
        lifecycle.push('close channel')
        notify(bytes(0, 3, u32(2), u32(0), u16(1), 7, 0))
      } else if (b[1] === 5) notify(bytes(0, 6, u32(2), u32(0)))
      else {
        if (fault === 'registration') {
          notify(bytes(0, 1, u32(2), u32(0), 1, 0, 2))
          writing = false
          return
        }
        notify(bytes(0, 1, u32(2), u32(0), 1, 0, 0, 7, 0))
        hello()
      }
    } else decoder.push(multi ? b.subarray(1) : b, handle)
    writing = false
  }
  const uuid = (x) => '6a4e' + x + '-667b-11e3-949a-0800200c9a66'
  Object.assign(rx, {
    uuid: uuid(multi ? '2810' : 'cd28'),
    properties: { notify: true },
    getDescriptors: async () => [{ uuid: 'test-cccd' }],
    stopNotifications: async () => { lifecycle.push('stop notifications') },
    startNotifications: async () => {
      if (!multi) hello()
    },
  })
  const tx = {
    uuid: uuid(multi ? '2820' : '4c80'),
    properties: { write: true },
    writeValueWithResponse: write,
    getDescriptors: async () => [],
  }
  device.name = 'Test Garmin'
  device.gatt = {
    connect: async () => {},
    disconnect: () => { lifecycle.push('disconnect') },
    getPrimaryServices: async () => [
      {
        uuid: uuid(multi ? '2800' : '2401'),
        getCharacteristics: async () => [rx, tx],
      },
    ],
  }
  return { device, commands, lengths, uploaded, events, lifecycle }
}
