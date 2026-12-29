// SPDX-License-Identifier: AGPL-3.0-or-later
import { Garmin } from './garmin.js';
import { check } from './wire.js';
export const bluetooth = navigator.bluetooth;
const uuid = (part) => '6a4e' + part + '-667b-11e3-949a-0800200c9a66';
const profiles = [
    {
        name: 'Multi-Link',
        service: uuid('2800'),
        pairs: Array.from({ length: 5 }, (_, i) => [
            uuid('281' + i),
            uuid('282' + i),
        ]),
    },
    {
        name: 'GFDI V1',
        service: uuid('2401'),
        pairs: [[uuid('cd28'), uuid('4c80')]],
    },
    {
        name: 'GFDI V0',
        service: '9b012401-bc30-ce9a-e111-0f67e491abde',
        pairs: [
            [
                '4acbcd28-7425-868e-f447-915c8f00d0cb',
                'df334c80-e6a7-d082-274d-78fc66f85e16',
            ],
        ],
    },
];
const properties = [
    'read',
    'write',
    'writeWithoutResponse',
    'notify',
    'indicate',
    'broadcast',
    'authenticatedSignedWrites',
    'reliableWrite',
    'writableAuxiliaries',
];
const recentKey = 'gadgetpage.recent.v1';
const remembered = new Map();
try {
    const saved = JSON.parse(localStorage.getItem(recentKey) || '[]');
    if (Array.isArray(saved)) {
        for (const item of saved.slice(0, 3)) {
            if (typeof item?.id === 'string' && typeof item.name === 'string')
                remembered.set(item.id, { id: item.id, name: item.name });
        }
    }
}
catch {
    // Private browsing or blocked storage can limit recall to this page.
}
export function recentWatches() {
    return Array.from(remembered.values());
}
export function forgetWatch(id) {
    remembered.delete(id);
    saveRecent();
}
function saveRecent() {
    try {
        if (remembered.size)
            localStorage.setItem(recentKey, JSON.stringify(recentWatches()));
        else
            localStorage.removeItem(recentKey);
    }
    catch {
        // The in-memory list still works for this tab.
    }
}
export class Link {
    log;
    fail;
    device;
    rx;
    closed = false;
    sizes = new Map();
    protocol;
    constructor(log, fail) {
        this.log = log;
        this.fail = fail;
    }
    ending = false;
    lost = () => this.fail(new Error('Watch disconnected'));
    notified = () => {
        const v = this.rx.value;
        const n = this.sizes.get(v.byteLength) ?? 0;
        this.sizes.set(v.byteLength, n + 1);
        if (!n)
            this.log('Notification size ' + v.byteLength + ' B');
        this.protocol.receive(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    };
    stats() {
        if (this.sizes.size)
            this.log('RX bytes × count: ' +
                Array.from(this.sizes, ([s, n]) => s + '×' + n).join(', '));
    }
    async disconnect() {
        if (this.closed || this.ending)
            return;
        this.ending = true;
        const cleanup = async () => {
            await this.protocol?.release();
            if (this.closed)
                return;
            await this.rx?.stopNotifications();
            this.log('Notifications stopped');
        };
        let timer;
        try {
            await Promise.race([
                cleanup(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Bluetooth cleanup timed out')), 6000);
                }),
            ]);
        }
        catch (error) {
            this.log('Disconnect cleanup · ' + error.message);
        }
        finally {
            clearTimeout(timer);
            this.close();
        }
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.stats();
        this.protocol?.stop();
        this.rx?.removeEventListener('characteristicvaluechanged', this.notified);
        this.device?.removeEventListener('gattserverdisconnected', this.lost);
        this.device?.gatt.disconnect();
    }
    async choose() {
        check(bluetooth, 'Web Bluetooth unavailable');
        this.log('Opening Bluetooth device chooser');
        return bluetooth.requestDevice({
            acceptAllDevices: true,
            optionalServices: profiles.map((p) => p.service),
        }).catch(async (error) => {
            this.log('Device chooser ' + error.name + ' · ' + error.message);
            const available = await bluetooth.getAvailability?.().catch(() => undefined);
            if (available === false)
                throw new Error('Bluetooth unavailable. Turn on Bluetooth in system settings and check browser permissions.');
            if (error.name === 'NotFoundError')
                throw new Error('No device selected. Check system Bluetooth, put the watch in pairing mode and select it in the device list.');
            throw error;
        });
    }
    async open(selected, known) {
        const device = known ?? await this.choose();
        const finishPairing = !!device.id && !remembered.has(device.id);
        check(!this.closed, 'Cancelled');
        this.device = device;
        device.addEventListener('gattserverdisconnected', this.lost);
        selected(device.name || 'Garmin watch');
        this.log('Connecting to GATT');
        await device.gatt.connect();
        if (this.closed) {
            device.gatt.disconnect();
            throw new Error('Cancelled');
        }
        const services = await device.gatt.getPrimaryServices();
        const maps = new Map();
        for (const s of services) {
            this.log('Service ' + s.uuid);
            const map = new Map();
            maps.set(s.uuid, map);
            for (const c of await s.getCharacteristics()) {
                map.set(c.uuid, c);
                this.log('  ' +
                    c.uuid +
                    ' ' +
                    properties.filter((k) => c.properties[k]).join(' '));
                try {
                    for (const d of await c.getDescriptors())
                        this.log('    Descriptor ' + d.uuid);
                }
                catch (e) {
                    this.log('    Descriptor discovery: ' + e.name);
                }
            }
        }
        for (const p of profiles) {
            const map = maps.get(p.service);
            if (!map)
                continue;
            const multi = p.service === uuid('2800');
            const pairs = multi
                ? [...p.pairs, ...p.pairs.map(([rx]) => [rx, rx])]
                : p.pairs;
            for (const [r, t] of pairs) {
                const rx = map.get(r), tx = map.get(t);
                if (!rx ||
                    !tx ||
                    !(rx.properties.notify || rx.properties.indicate) ||
                    !(tx.properties.write || tx.properties.writeWithoutResponse))
                    continue;
                check(!this.closed, 'Cancelled');
                this.log(p.name + ' · TX limit ' + (multi ? 20 : 19) + ' B');
                const protocol = new Garmin(multi, (b) => tx.properties.write
                    ? tx.writeValueWithResponse(b)
                    : tx.writeValueWithoutResponse(b), this.log, this.fail);
                this.protocol = protocol;
                this.rx = rx;
                rx.addEventListener('characteristicvaluechanged', this.notified);
                await rx.startNotifications();
                this.log('Notifications started on ' + rx.uuid);
                check(!this.closed, 'Cancelled');
                await protocol.start(finishPairing);
                check(!this.closed, 'Cancelled');
                if (device.id) {
                    const recent = recentWatches().filter(item => item.id !== device.id);
                    recent.unshift({ id: device.id, name: device.name || 'Garmin watch' });
                    remembered.clear();
                    for (const item of recent.slice(0, 3))
                        remembered.set(item.id, item);
                    saveRecent();
                }
                return p.name;
            }
        }
        throw new Error('No usable Garmin transfer service. Try watch pairing mode.');
    }
}
