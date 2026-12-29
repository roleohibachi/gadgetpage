// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytes, check, u16, u32 } from './wire.js';
const table = Uint32Array.from({ length: 256 }, (_, i) => {
    for (let j = 0; j < 8; j++)
        i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
    return i;
});
function crc32(data) {
    let sum = 0xffffffff;
    for (const b of data)
        sum = table[(sum ^ b) & 255] ^ (sum >>> 8);
    return ~sum;
}
// ZIP store method. Keep each verified FIT as a separate Blob so assembling
// the archive doesn't require copying the entire collection into one buffer.
export class FitZip {
    parts = [];
    directory = [];
    offset = 0;
    directorySize = 0;
    add(filename, data, date) {
        const name = new TextEncoder().encode(filename);
        const t = date ?? new Date();
        const time = (t.getHours() << 11) | (t.getMinutes() << 5) | (t.getSeconds() >> 1);
        const day = ((Math.min(2107, Math.max(1980, t.getFullYear())) - 1980) << 9) |
            ((t.getMonth() + 1) << 5) | t.getDate();
        const common = bytes(u16(20), u16(0x800), u16(0), u16(time), u16(day), u32(crc32(data)), u32(data.length), u32(data.length), u16(name.length), u16(0));
        const header = bytes(u32(0x04034b50), common, name);
        const entry = bytes(u32(0x02014b50), u16(20), common, new Uint8Array(10), u32(this.offset), name);
        const size = this.offset + header.length + data.length;
        check(size + this.directorySize + entry.length + 22 < 2 ** 32 && this.parts.length < 65534, 'Collection exceeds ZIP limits.');
        this.parts.push(new Blob([header, data]));
        this.directory.push(entry);
        this.offset = size;
        this.directorySize += entry.length;
    }
    get count() { return this.parts.length; }
    finish() {
        const end = bytes(u32(0x06054b50), u32(0), u16(this.count), u16(this.count), u32(this.directorySize), u32(this.offset), u16(0));
        return new Blob([...this.parts, ...this.directory, end], { type: 'application/zip' });
    }
}
