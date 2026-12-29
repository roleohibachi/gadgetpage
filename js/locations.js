// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytes, check, crc, u16, u32, validateFit, view } from './wire.js';
import { shortName } from './course.js';
const scale = 2 ** 31 / 180;
const limit = 1000;
export function coordinates(input, name) {
    const values = input.split(',').map(v => v.trim());
    check(values.length === 2 && values.every(v => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(v)), 'Enter decimal latitude, longitude.');
    return { name, lat: Number(values[0]), lon: Number(values[1]) };
}
// Garmin private messages 189 (import mode) and 29 (waypoint).
// Rebuild even imported files so replace/delete instructions never pass through.
export function locations(points) {
    check(points.length, 'No saved locations found.');
    check(points.length <= limit, 'Choose up to 1,000 locations.');
    const names = new Set();
    const records = points.map(({ name, lat, lon, elevation }, i) => {
        check(Math.abs(lat) <= 90 && Math.abs(lon) <= 180, 'Latitude must be −90 to 90 and longitude −180 to 180.');
        const label = shortName(name.replace(/\0/g, '')) || 'Point ' + (i + 1);
        check(!names.has(label), 'Use distinct names within the first 15 UTF-8 bytes.');
        names.add(label);
        const text = new Uint8Array(16);
        text.set(new TextEncoder().encode(label));
        const altitude = elevation === undefined ? 65535 : Math.round((elevation + 500) * 5);
        const longitude = Math.round(lon * scale);
        return bytes(3, text, u32(Math.round(lat * scale)), u32(longitude === 0x7fffffff ? 0x80000000 : longitude), u16(altitude));
    });
    const body = bytes(0x40, 0, 0, u16(0), 4, 0, 1, 0, 1, 2, 0x84, 2, 2, 0x84, 4, 4, 0x86, 0, 8, u16(255), u16(1), u32(Math.floor(Date.now() / 1000) - 631065600), 0x41, 0, 0, u16(49), 1, 0, 2, 0x84, 1, u16(100), 0x42, 0, 0, u16(189), 1, 0, 1, 2, 2, 0, // append
    0x43, 0, 0, u16(29), 4, 0, 16, 7, 1, 4, 0x85, 2, 4, 0x85, 4, 2, 0x84, ...records);
    const header = bytes(14, 16, u16(100), u32(body.length), 46, 70, 73, 84);
    const data = bytes(header, u16(crc(header)), body, u16(crc(body)));
    const summary = points.length === 1
        ? [...names][0] + ' · ' + points[0].lat.toFixed(6) + ', ' + points[0].lon.toFixed(6)
        : points.length + ' locations';
    return { data, summary };
}
export function readLocations(data) {
    validateFit(data, 8);
    const b = view(data.subarray(0, -2));
    const defs = new Map();
    const points = [];
    const decoder = new TextDecoder();
    let i = data[0];
    while (i < b.byteLength) {
        const tag = data[i++];
        check(!(tag & 0xa0), 'Unsupported compressed or developer FIT record.');
        const local = tag & 15;
        if (tag & 64) {
            const little = data[i + 1] === 0;
            const id = b.getUint16(i + 2, little);
            const length = b.getUint8(i + 4) * 3;
            i += 5;
            check(i + length <= b.byteLength, 'Incomplete FIT definition.');
            const fields = data.subarray(i, i + length);
            let size = 0;
            for (let f = 0; f < length; f += 3)
                size += fields[f + 1];
            defs.set(local, { id, little, fields, size });
            i += length;
            continue;
        }
        const def = defs.get(local);
        check(def && i + def.size <= b.byteLength, 'Invalid FIT record.');
        const { id, little, fields, size } = def;
        if (id !== 29) {
            i += size;
            continue;
        }
        const point = { name: '', lat: NaN, lon: NaN };
        for (let f = 0; f < fields.length; f += 3) {
            const key = fields[f], n = fields[f + 1], type = fields[f + 2];
            if (key === 0 && type === 7)
                point.name = decoder.decode(data.subarray(i, i + n)).split('\0')[0];
            if ((key === 1 || key === 2) && n === 4 && type === 0x85) {
                const value = b.getInt32(i, little);
                check(value !== 0x7fffffff, 'Missing waypoint coordinates.');
                point[key === 1 ? 'lat' : 'lon'] = value / scale;
            }
            if (key === 4 && n === 2 && type === 0x84) {
                const alt = b.getUint16(i, little);
                if (alt !== 65535)
                    point.elevation = alt / 5 - 500;
            }
            i += n;
        }
        check(Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180, 'Invalid waypoint coordinates.');
        points.push(point);
        check(points.length <= limit, 'Choose up to 1,000 locations.');
    }
    return points;
}
export function waypointGpx(points) {
    const rows = points.map(({ name, lat, lon, elevation }) => {
        const text = name.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const ele = elevation === undefined ? '' : '<ele>' + elevation.toFixed(1) + '</ele>';
        // Fixed decimals avoid scientific notation and preserve FIT semicircle precision.
        return '  <wpt lat="' + lat.toFixed(9) + '" lon="' + lon.toFixed(9) + '">' +
            ele + '<name>' + text + '</name></wpt>';
    });
    return new TextEncoder().encode([
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="GadgetPage" xmlns="http://www.topografix.com/GPX/1/1">',
        ...rows, '</gpx>', '',
    ].join('\n'));
}
