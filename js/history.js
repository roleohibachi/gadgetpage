// SPDX-License-Identifier: AGPL-3.0-or-later
// Read-only subset of Gadgetbridge's gdi_smart.proto and gdi_file_access.proto.
import { bytes, check } from './wire.js';
// Smart.file_access_service (43), Service.item_list_request (9).
// Request up to 64 entries with modified time. Omit exclude_all_flags.
export const listRequest = bytes(0xda, 2, 6, 0x4a, 4, 0x18, 64, 0x38, 0);
function fields(data) {
    let pos = 0;
    function read() {
        let value = 0;
        for (let shift = 0; shift < 70; shift += 7) {
            check(pos < data.length, 'Truncated protobuf');
            const b = data[pos++];
            value += (b & 127) * 2 ** shift;
            if (!(b & 128))
                return value;
        }
        throw Error('Oversized protobuf integer');
    }
    const blobs = new Map(), numbers = new Map();
    while (pos < data.length) {
        const key = read(), tag = Math.floor(key / 8), wire = key % 8;
        check(tag > 0, 'Invalid protobuf field');
        if (wire === 0)
            numbers.set(tag, read());
        else if (wire === 2) {
            const end = readLength();
            const values = blobs.get(tag) ?? [];
            values.push(data.subarray(pos, end));
            blobs.set(tag, values);
            pos = end;
        }
        else if (wire === 1 || wire === 5)
            pos += wire === 1 ? 8 : 4;
        else
            throw Error('Unsupported protobuf encoding');
        check(pos <= data.length, 'Truncated protobuf field');
    }
    function readLength() {
        const n = read();
        return pos + n;
    }
    return { numbers, blobs };
}
export function describeList(data) {
    const service = fields(data).blobs.get(43)?.[0];
    const response = service && fields(service).blobs.get(10)?.[0];
    if (!response)
        return 'Watch returned no File Access listing.';
    const { numbers, blobs } = fields(response);
    if (numbers.get(1))
        return 'File Access list rejected with status ' + numbers.get(1);
    const items = blobs.get(4) ?? [];
    let activities = 0, unknown = 0;
    for (const item of items) {
        const type = fields(item).blobs.get(2)?.[0];
        const raw = type && fields(type).blobs.get(2)?.[0];
        if (!raw)
            unknown++;
        else if (/^(FIT_TYPE_4|ACTIVITY|FIT_ACTIVITY)$/i.test(new TextDecoder().decode(raw)))
            activities++;
    }
    return ('File Access first page: ' +
        items.length +
        ' items, ' +
        activities +
        ' identified activities, ' +
        unknown +
        ' without type names.');
}
