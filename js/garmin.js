// SPDX-License-Identifier: AGPL-3.0-or-later
// Protocol adapted from Gadgetbridge GarminSupport, CommunicatorV1/V2,
// FileTransferHandler and messages. See README.md for attribution.
import { bytes, check, crc, Decoder, frame, int, short, u16, u32, validateFit, directoryFiles, fileHeader, } from './wire.js';
const STATUS = 5000, GET = 5002, PUT = 5003, DATA = 5004, CREATE = 5005, INFO = 5024, EVENT = 5030, TYPES = 5031, CONFIG = 5050, AUTH = 5101;
const string = (s) => bytes(s.length, new TextEncoder().encode(s));
const control = (command, service) => bytes(0, command, u32(2), u32(0), u16(service), 0);
class MissingIndex extends Error {
}
class RangeTooLong extends MissingIndex {
}
export class Garmin {
    multi;
    write;
    log;
    fail;
    product = 0;
    highestFit = 0;
    lastUpload = new Map();
    listed = new Set();
    decoder = new Decoder();
    channel = 0;
    closing = false;
    pendingChunk;
    channelClosed;
    maxPacket = 375;
    writes = Promise.resolve();
    inbox = [];
    wake;
    stopped;
    interrupt;
    interrupted = new Promise((resolve) => {
        this.interrupt = resolve;
    });
    configured = false;
    info = false;
    constructor(multi, write, log, fail) {
        this.multi = multi;
        this.write = write;
        this.log = log;
        this.fail = fail;
    }
    stop(error = new Error('Disconnected')) {
        if (this.stopped)
            return;
        this.stopped = error;
        this.interrupt();
        this.wake?.();
    }
    async release() {
        this.closing = true;
        // An upload block can span many BLE writes. Let the watch acknowledge it
        // before closing our channel, while blocking any subsequent blocks.
        if (this.pendingChunk) {
            this.log('Waiting for the current upload block');
            await this.pendingChunk;
        }
        await this.writes;
        if (this.stopped || !this.channel)
            return;
        const closed = new Promise((resolve) => { this.channelClosed = resolve; });
        this.log('Closing Multi-Link channel ' + this.channel);
        this.queue(bytes(0, 2, u32(2), u32(0), u16(1), this.channel));
        await this.writes;
        await Promise.race([closed, this.interrupted]);
    }
    fatal(error) {
        if (!this.stopped) {
            this.stop(error);
            this.fail(error);
        }
    }
    queue(packet) {
        this.writes = this.writes
            .then(async () => {
            if (this.stopped)
                return;
            const timer = setTimeout(() => this.fatal(new Error('Bluetooth write timed out')), 12000);
            try {
                await Promise.race([this.write(packet), this.interrupted]);
            }
            finally {
                clearTimeout(timer);
            }
        })
            .catch((e) => this.fatal(e));
    }
    send(id, body = new Uint8Array()) {
        if (this.closing)
            return;
        const wire = frame(id, body);
        for (let i = 0; i < wire.length; i += 19) {
            const part = wire.subarray(i, i + 19);
            this.queue(this.multi ? bytes(this.channel, part) : part);
        }
    }
    ack(id, extra = new Uint8Array(), status = 0) {
        this.send(STATUS, bytes(u16(id), status, extra));
    }
    receive(packet) {
        if (this.stopped || !packet.length)
            return;
        try {
            if (this.multi) {
                if (packet[0] === 0) {
                    if (int(packet, 2) !== 2 || int(packet, 6) !== 0)
                        return;
                    if (this.closing) {
                        if (packet[1] === 3 && packet.length >= 14 &&
                            short(packet, 10) === 1 && packet[12] === this.channel) {
                            this.log('Channel close status ' + packet[13]);
                            this.channelClosed?.();
                        }
                        return;
                    }
                    if (packet[1] === 6)
                        this.queue(control(0, 1));
                    if (packet[1] === 1 && short(packet, 10) === 1) {
                        this.log('GFDI registration status ' + packet[12] + ', channel ' + (packet[13] ?? 'absent'));
                        check(packet[12] === 0 && packet[13], 'Multi-Link registration failed (status ' + packet[12] + '). Disconnect the phone and pair the watch in system Bluetooth settings, then retry.');
                        check(!packet[14], 'Watch requires reliable Multi-Link, currently unsupported');
                        this.channel = packet[13];
                        this.log('Multi-Link channel ' + this.channel);
                    }
                    return;
                }
                if (this.channel !== packet[0])
                    return;
                packet = packet.subarray(1);
            }
            this.decoder.push(packet, (id, b) => this.message(id, b));
        }
        catch (e) {
            this.fatal(e);
        }
    }
    message(id, b) {
        if (id === INFO) {
            const version = short(b);
            this.product = short(b, 2);
            this.maxPacket = Math.min(short(b, 10) || 375, 4096);
            this.log('Product ' +
                this.product +
                ' · firmware ' +
                (short(b, 8) / 100).toFixed(2) +
                ' · GFDI packet limit ' +
                this.maxPacket);
            this.ack(INFO, bytes(u16(150), u16(-1), u32(-1), u16(7791), u16(-1), string('GadgetPage'), string('Web'), string('Browser'), Number(version >= 100 && version < 200)));
            this.info = true;
        }
        else if (id === CONFIG) {
            check(b.length === b[0] + 1, 'Invalid capability bitmap');
            this.log('Capabilities ' +
                Array.from(b.subarray(1), (n) => n.toString(16).padStart(2, '0')).join(' '));
            this.ack(CONFIG);
            // FIT link, sync, host requests, workouts and explicit archive handling.
            this.send(CONFIG, bytes(15, 0x29, 0, 4, 32, new Uint8Array(11)));
            this.configured = true;
        }
        else if (id === AUTH) {
            check(b.length === 5, 'Unknown auth negotiation');
            this.ack(id, bytes(0, b));
            this.log('Answered authentication negotiation');
        }
        else if (id === STATUS || id === DATA) {
            if (id === STATUS) {
                const original = short(b);
                if (original !== DATA)
                    this.log('Status ' + original + ' → ' + b[2]);
                if (original === CONFIG)
                    check(b[2] === 0, 'Host configuration rejected');
                if (![TYPES, 5007, CREATE, GET, PUT, DATA].includes(original))
                    return;
            }
            check(this.inbox.length < 32, 'Unexpected transfer backlog');
            this.inbox.push({ id, body: b });
        }
        else {
            const supported = [5009, 5023, 5037].includes(id);
            if (!supported)
                this.log('Unsupported GFDI request ' + id);
            this.ack(id, undefined, supported ? 0 : 2);
            return;
        }
        this.wake?.();
    }
    async wait(until, step) {
        const deadline = Date.now() + 20000;
        while (!this.stopped && !until()) {
            check(Date.now() < deadline, 'Timeout waiting for ' + step);
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, deadline - Date.now());
                this.wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            this.wake = undefined;
        }
        if (this.stopped)
            throw this.stopped;
    }
    async next(id) {
        await this.wait(() => this.inbox.length > 0, 'message ' + id);
        const p = this.inbox.shift();
        check(p.id === id, 'Unexpected message ' + p.id);
        return p.body;
    }
    async request(id, body = new Uint8Array()) {
        check(!this.closing, 'Cancelled');
        this.send(id, body);
        const response = await this.next(STATUS);
        check(short(response) === id && response.length >= 3, 'Mismatched response for ' + id);
        if (id === TYPES && response[2] !== 0) {
            this.log('File type query declined, trying legacy directory');
            return new Uint8Array();
        }
        if (id === 5007) {
            this.log('Legacy filter ' +
                body[0] +
                ' reply bytes ' +
                Array.from(response.subarray(2)).join(', '));
            if (response[2] !== 0)
                this.log('File filter declined; continuing legacy sync');
            return response.subarray(3);
        }
        if (id === GET &&
            response[2] === 0 &&
            response[3] === 6 &&
            int(body, 9) > 0)
            throw new RangeTooLong('Requested range exceeds file');
        if (id === GET && response[2] === 0 && [1, 2].includes(response[3])) {
            throw new MissingIndex(response[3] === 1 ? 'index not found' : 'not readable');
        }
        check(response[2] === 0 && (id === TYPES || response[3] === 0), 'Watch rejected ' +
            id +
            ' (status ' +
            response[2] +
            ', detail ' +
            response[3] +
            ')');
        return response.subarray(id === TYPES ? 3 : 4);
    }
    async start(finishPairing = false) {
        if (this.multi)
            this.queue(control(5, 0));
        await this.wait(() => this.info && this.configured, 'device information and configuration');
        const types = await this.request(TYPES);
        const names = [];
        for (let i = 1, n = 0; n < types[0]; n++) {
            check(i + 3 + types[i + 2] <= types.length, 'Invalid file type list');
            names.push(types[i] + '/' + types[i + 1]);
            i += 3 + types[i + 2];
        }
        if (names.length)
            this.log('File types ' + names.join(', '));
        this.send(EVENT, bytes(8, 0));
        if (finishPairing) {
            // First connection sequence from GarminSupport.completeInitialization.
            for (const [event, name] of [
                [4, 'pair complete'],
                [0, 'sync complete'],
                [14, 'setup wizard complete'],
            ]) {
                this.log('Sending ' + name);
                this.send(EVENT, bytes(event, 0));
            }
        }
        await this.writes;
        if (this.stopped)
            throw this.stopped;
    }
    async get(index, progress, limit = 0) {
        const status = await this.request(GET, bytes(u16(index), u32(0), 1, u16(0), u32(limit), 0));
        const reported = int(status);
        // A range request can still report the total size of the source file.
        const size = limit ? Math.min(limit, reported) : reported;
        if (limit)
            this.log(`Index ${index} requested ${limit} B, watch reported ${reported} B`);
        check(size <= 64 * 1024 * 1024, 'Transfer exceeds 64 MiB limit');
        const data = new Uint8Array(size);
        let pos = 0, sum = 0;
        while (pos < size) {
            const b = await this.next(DATA);
            const chunk = b.subarray(7);
            if (limit) {
                this.log(`Index ${index} chunk offset ${int(b, 3)}, length ${chunk.length} B`);
                if (pos + chunk.length > size) {
                    this.ack(DATA, bytes(2, u32(pos)));
                    await this.writes;
                    throw new Error('Watch sent more than the requested header. Scan stopped.');
                }
            }
            check(chunk.length && int(b, 3) === pos && pos + chunk.length <= size, 'Bad download offset or length');
            sum = crc(chunk, sum);
            check(sum === short(b, 1), 'Download CRC failed');
            data.set(chunk, pos);
            pos += chunk.length;
            this.ack(DATA, bytes(0, u32(pos)));
            progress(pos, size);
        }
        await this.writes;
        if (this.stopped)
            throw this.stopped;
        return data;
    }
    async header(index) {
        // A one-point locations file can be shorter than the usual 128-byte probe.
        for (const limit of [128, 64, 32]) {
            try {
                return await this.get(index, () => { }, limit);
            }
            catch (e) {
                if (!(e instanceof RangeTooLong) || limit === 32)
                    throw e;
            }
        }
    }
    async older(progress, start, mode = 4, action = 'older', checked = new Set()) {
        const recent = await this.list(() => { }, mode);
        if (start !== undefined)
            check(Number.isInteger(start) && start >= 0 && start <= 65535, 'Invalid index');
        const anchor = recent.reduce((min, item) => Math.min(min, item.index), 65536);
        // Include gaps between listed files and a few newer, unlisted imports.
        // An upload slot may be a high temporary index. Probe it separately.
        // Observed LCTNS.FIT on the 920XT. Verify its type like any other candidate.
        const hint = mode === 8 && this.product === 1765 ? 10 : 0;
        const upper = Math.max(hint, start ?? 0, this.highestFit ? Math.min(65535, this.highestFit + 4) : 0);
        const slot = this.lastUpload.get(mode);
        const available = (index) => !this.listed.has(index) && !checked.has(index);
        let remaining = slot && slot > upper && available(slot) ? 1 : 0;
        for (let i = upper; i > 0; i--)
            if (available(i))
                remaining++;
        if (action === 'initial' && recent.length)
            return { recent, found: [], next: undefined, remaining };
        const all = action === 'all' || (action === 'older' && remaining <= 100);
        let next = all ? upper : start ?? (anchor !== 65536 ? anchor - 1 : upper || undefined);
        const found = [];
        const limit = all ? remaining : 20;
        if (all)
            this.log('Scanning ' + limit + ' unchecked indices through #1');
        let count = 0;
        const priority = all || start === undefined ? [hint, slot].filter((n) => !!n) : [];
        while (priority.length || next) {
            const preferred = priority.shift();
            const index = preferred ?? next;
            if (preferred === undefined)
                next = index - 1;
            if (!available(index))
                continue;
            checked.add(index);
            remaining--;
            this.log('Requesting header #' + index);
            let data;
            try {
                data = await this.header(index);
            }
            catch (e) {
                if (!(e instanceof MissingIndex))
                    throw e;
                this.log('Index ' + index + ' ' + e.message);
            }
            if (data) {
                try {
                    const header = fileHeader(data, mode);
                    found.push({ index, ...header });
                    this.log('FIT type ' + header.kind + ' #' + index + ' declared size ' + header.size);
                }
                catch (e) {
                    this.log('Skipped #' + index + ' ' + e.message);
                }
            }
            progress(++count, limit);
            // Finish a group of five to include nearby matches without another tap.
            if (!all && index === hint && found.length)
                break;
            if (!all && (count === limit || (found.length && count % 5 === 0)))
                break;
        }
        return { recent, found, next, remaining };
    }
    async previous(progress, start) {
        const items = await this.list(progress);
        const anchor = items.reduce((min, item) => Math.min(min, item.index), 65536);
        if (start === undefined && (anchor === 65536 || anchor <= 1))
            return;
        const first = start ?? anchor - 1;
        check(Number.isInteger(first) && first >= 1 && first <= 65534, 'Invalid start index');
        this.log('Starting direct reads at #' + first);
        for (let index = first; index >= Math.max(1, first - 4); index--) {
            if (this.listed.has(index))
                continue;
            this.log('Reading unlisted index ' + index);
            let data;
            try {
                data = await this.get(index, progress);
            }
            catch (e) {
                if (!(e instanceof MissingIndex))
                    throw e;
                this.log('Index ' + index + ' ' + e.message);
                continue;
            }
            this.log('Index ' + index + ' returned ' + data.length + ' bytes');
            try {
                validateFit(data, 4);
            }
            catch (e) {
                this.log('Skipped index ' + index + ': ' + e.message);
                continue;
            }
            this.log('Verified FIT activity at index ' + index);
            return { index, data };
        }
    }
    async list(progress, mode = 4) {
        // Establish the legacy sync filter before requesting supported types and
        // the directory, following Gadgetbridge's synchronization sequence.
        await this.request(5007, bytes(0));
        await this.request(TYPES);
        const directory = await this.get(0, progress);
        check(directory.length % 16 === 0, 'Incomplete Garmin directory');
        const counts = new Map();
        for (let i = 0; i < directory.length; i += 16) {
            const type = directory[i + 2] + '/' + directory[i + 3];
            counts.set(type, (counts.get(type) ?? 0) + 1);
        }
        this.log('Directory: ' +
            directory.length +
            ' bytes; entry types ' +
            (Array.from(counts, ([type, count]) => type + '×' + count).join(', ') ||
                'none'));
        this.listed.clear();
        this.highestFit = 0;
        for (let i = 0; i < directory.length; i += 16) {
            const index = short(directory, i);
            this.listed.add(index);
            if (directory[i + 2] === 128)
                this.highestFit = Math.max(this.highestFit, index);
        }
        this.log('Highest listed FIT index: ' + this.highestFit);
        return directoryFiles(directory, mode);
    }
    async download(index, progress, kind = 4) {
        check(index > 0 && index <= 65535, 'Invalid file index');
        const data = await this.get(index, progress);
        // Monitoring files may contain multiple concatenated FIT streams.
        let remaining = data;
        do {
            const length = ![15, 28, 32].includes(kind) || remaining.length < 12
                ? remaining.length : remaining[0] + int(remaining, 4) + 2;
            validateFit(remaining.subarray(0, length), kind);
            remaining = remaining.subarray(length);
        } while (remaining.length);
        return data;
    }
    async upload(file, progress, kind = 5) {
        check(kind === 5 || kind === 6 || kind === 8, 'Unsupported upload type');
        validateFit(file, kind);
        const name = kind === 8 ? 'Locations' : kind === 6 ? 'Course' : 'Workout';
        check(this.maxPacket > 13, 'Unsupported GFDI packet size');
        this.log('Creating ' + name + ' file 128/' + kind + ', ' + file.length + ' bytes');
        const created = await this.request(CREATE, bytes(u32(file.length), 128, kind, u16(0), 0, 0, u16(65535), u16(0), crypto.getRandomValues(new Uint8Array(8))));
        check(short(created) > 0 && created[2] === 128 && created[3] === kind, 'Watch returned an invalid ' + name.toLowerCase() + ' slot');
        this.log(name + ' slot ' + short(created));
        const ready = await this.request(PUT, bytes(u16(short(created)), u32(file.length), u32(0), u16(0)));
        check(int(ready) === 0 && short(ready, 8) === 0, 'Cannot resume an existing upload');
        let sum = 0, pos = 0;
        while (pos < file.length) {
            const chunk = file.subarray(pos, pos + this.maxPacket - 13);
            sum = crc(chunk, sum);
            this.pendingChunk = this.request(DATA, bytes(0, u16(sum), u32(pos), chunk));
            const reply = await this.pendingChunk;
            this.pendingChunk = undefined;
            pos += chunk.length;
            this.log(name + ' acknowledged ' + int(reply) + ' of ' + file.length + ' bytes');
            check(int(reply) === pos, 'Wrong ' + name.toLowerCase() + ' acknowledgement offset');
            check(!this.closing, 'Cancelled');
            progress(pos, file.length);
        }
        this.send(EVENT, bytes(0, 0));
        await this.writes;
        this.lastUpload.set(kind, short(created));
        if (this.stopped)
            throw this.stopped;
    }
}
