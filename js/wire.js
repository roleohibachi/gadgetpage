// SPDX-License-Identifier: AGPL-3.0-or-later
// Adapted from Gadgetbridge Garmin CobsCoDec, ChecksumCalculator and GFDIMessage.
export function check(value, reason) {
    if (!value)
        throw new Error(reason);
}
export const bytes = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + (typeof p === 'number' ? 1 : p.length), 0));
    let i = 0;
    for (const p of parts) {
        if (typeof p === 'number')
            out[i++] = p;
        else {
            out.set(p, i);
            i += p.length;
        }
    }
    return out;
};
export const u16 = (n) => bytes(n, n >>> 8);
export const u32 = (n) => bytes(u16(n), u16(n >>> 16));
export const view = (b) => new DataView(b.buffer, b.byteOffset, b.length);
export const short = (b, i = 0) => view(b).getUint16(i, true);
export const int = (b, i = 0) => view(b).getUint32(i, true);
export function crc(b, seed = 0) {
    for (const x of b) {
        seed ^= x;
        for (let j = 0; j < 8; j++)
            seed = (seed >>> 1) ^ (seed & 1 ? 0xa001 : 0);
    }
    return seed;
}
export function frame(type, body = new Uint8Array()) {
    const data = bytes(u16(body.length + 6), u16(type), body);
    const result = [0, 0];
    let code = 1;
    for (const b of bytes(data, u16(crc(data)))) {
        if (b)
            result.push(b);
        if (!b || result.length - code === 255) {
            result[code] = result.length - code;
            code = result.push(0) - 1;
        }
    }
    result[code] = result.length - code;
    result.push(0);
    return Uint8Array.from(result);
}
export class Decoder {
    pending = [];
    push(chunk, receive) {
        for (const b of chunk) {
            if (b) {
                check(this.pending.length < 66000, 'Oversized GFDI frame');
                this.pending.push(b);
            }
            else if (this.pending.length) {
                const encoded = this.pending;
                this.pending = [];
                const data = [];
                for (let i = 0; i < encoded.length;) {
                    const code = encoded[i++];
                    check(i + code - 1 <= encoded.length, 'Truncated COBS block');
                    for (let j = 1; j < code; j++)
                        data.push(encoded[i++]);
                    if (code !== 255 && i < encoded.length)
                        data.push(0);
                }
                const raw = Uint8Array.from(data);
                check(raw.length >= 6 && short(raw) === raw.length && crc(raw) === 0, 'Bad GFDI length or CRC');
                const id = short(raw, 2);
                receive(id & 0x8000 ? 5000 + (id & 255) : id, raw.subarray(4, -2));
            }
        }
    }
}
function matches(kind, mode) {
    return mode === 32 ? [15, 28, 32].includes(kind) : kind === mode;
}
export function directoryFiles(directory, mode = 4) {
    check(directory.length % 16 === 0, 'Incomplete Garmin directory');
    const entries = [];
    for (let i = 0; i < directory.length; i += 16) {
        const index = short(directory, i);
        const kind = directory[i + 3];
        if (index && directory[i + 2] === 128 &&
            matches(kind, mode)) {
            const time = int(directory, i + 12);
            entries.push({
                index, kind,
                size: int(directory, i + 8),
                date: time ? new Date((time + 631065600) * 1000) : null,
            });
        }
    }
    return entries.sort((a, b) => Number(b.date) - Number(a.date));
}
// FIT file_id must be the first data message. Locate its type by field number.
export function validateFit(b, kind) {
    const h = b[0];
    check((h === 12 || h === 14) &&
        b.length >= h + 2 &&
        int(b, 8) === 0x5449462e &&
        int(b, 4) + h + 2 === b.length, 'Invalid FIT header or size');
    if (h === 14 && short(b, 12))
        check(crc(b.subarray(0, h)) === 0, 'FIT header CRC failed');
    check(crc(b) === 0 || (h === 14 && !short(b, 12) && crc(b.subarray(h)) === 0), 'FIT CRC failed');
    readIdentity(b.subarray(0, -2), kind);
}
export function fileHeader(b, mode) {
    const h = b[0];
    check((h === 12 || h === 14) && b.length >= h && int(b, 8) === 0x5449462e, 'Invalid FIT header');
    if (h === 14 && short(b, 12))
        check(crc(b.subarray(0, h)) === 0, 'FIT header CRC failed');
    const size = h + int(b, 4) + 2;
    check(size >= b.length || mode === 32, 'Inconsistent FIT length');
    const { kind, date } = readIdentity(b.subarray(0, size - 2), mode, true);
    return { size, date, kind };
}
function readIdentity(b, kind, scanning = false) {
    const h = b[0];
    let i = h;
    const defs = new Map();
    while (i < b.length) {
        const tag = b[i++], local = tag & 15;
        check(!(tag & 128), 'Unexpected compressed FIT header');
        if (tag & 64) {
            const little = b[i + 1] === 0, global = view(b).getUint16(i + 2, little);
            const count = b[i + 4];
            i += 5;
            let offset = -1, time = -1, length = 0;
            for (let j = 0; j < count; j++, i += 3) {
                if (b[i] === 0 && b[i + 1] === 1 && [0, 2].includes(b[i + 2]))
                    offset = length;
                if (b[i] === 4 && b[i + 1] === 4)
                    time = length;
                length += b[i + 1];
            }
            if (tag & 32) {
                const dev = b[i++];
                for (let j = 0; j < dev; j++, i += 3)
                    length += b[i + 1];
            }
            defs.set(local, { global, offset, length, time, little });
        }
        else {
            const d = defs.get(local);
            const actual = d && b[i + d.offset];
            check(d &&
                d.global === 0 &&
                d.offset >= 0 &&
                i + d.length <= b.length && actual !== undefined, 'Invalid or incomplete FIT file ID');
            check(scanning && kind === 32 ? matches(actual, 32) : actual === kind, scanning ? 'FIT type ' + actual + ' does not match selected mode' :
                kind === 6 ? 'Expected a FIT course' :
                    kind === 5 ? 'Expected a FIT workout' :
                        kind === 8 ? 'Expected a FIT locations file' :
                            kind === 4 ? 'Expected a FIT activity' : 'Expected a FIT monitoring file');
            const stamp = d.time < 0 ? 0 : view(b).getUint32(i + d.time, d.little);
            const date = stamp && stamp !== 0xffffffff
                ? new Date((stamp + 631065600) * 1000)
                : null;
            return { date, kind: actual };
        }
    }
    throw new Error('Missing FIT file ID');
}
