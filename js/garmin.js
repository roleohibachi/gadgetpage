// SPDX-License-Identifier: AGPL-3.0-or-later
// Protocol adapted from Gadgetbridge GarminSupport, CommunicatorV1/V2,
// FileTransferHandler and messages. See README.md for attribution.
import { bytes, check, crc, Decoder, frame, int, short, u16, u32, validateFit, activities, } from './wire.js';
const STATUS = 5000, GET = 5002, DATA = 5004, INFO = 5024, EVENT = 5030, TYPES = 5031, CONFIG = 5050, AUTH = 5101;
const string = (s) => bytes(s.length, new TextEncoder().encode(s));
const control = (command, service) => bytes(0, command, u32(2), u32(0), u16(service), 0);
export class Garmin {
    multi;
    write;
    log;
    fail;
    decoder = new Decoder();
    channel = 0;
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
                    if (packet[1] === 6)
                        this.queue(control(0, 1));
                    if (packet[1] === 1 && short(packet, 10) === 1) {
                        check(packet[12] === 0 && packet[13], 'GFDI registration failed');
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
            this.maxPacket = Math.min(short(b, 10) || 375, 4096);
            this.log('Product ' +
                short(b, 2) +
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
                if (![TYPES, 5007, GET, DATA].includes(original))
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
        check(response[2] === 0 && (id === TYPES || response[3] === 0), 'Watch rejected ' +
            id +
            ' (status ' +
            response[2] +
            ', detail ' +
            response[3] +
            ')');
        return response.subarray(id === TYPES ? 3 : 4);
    }
    async start() {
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
        await this.writes;
        if (this.stopped)
            throw this.stopped;
    }
    async get(index, progress) {
        const status = await this.request(GET, bytes(u16(index), u32(0), 1, u16(0), u32(0), 0));
        const size = int(status);
        check(size <= 64 * 1024 * 1024, 'Transfer exceeds 64 MiB limit');
        const data = new Uint8Array(size);
        let pos = 0, sum = 0;
        while (pos < size) {
            const b = await this.next(DATA);
            const chunk = b.subarray(7);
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
    async list(progress) {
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
        return activities(directory);
    }
    async download(index, progress) {
        check(index > 0 && index <= 65535, 'Invalid activity index');
        const data = await this.get(index, progress);
        validateFit(data, 4);
        return data;
    }
}
