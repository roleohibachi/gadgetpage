// SPDX-License-Identifier: AGPL-3.0-or-later
import { bluetooth, Link, recentWatches, forgetWatch } from './ble.js';
import { convertGpx } from './course.js';
import { validateFit } from './wire.js';
const el = (id) => document.getElementById(id);
const button = (id) => el(id);
const connect = button('connect'), cancel = button('cancel'), list = button('list'), upload = button('upload');
const kind = el('kind'), file = el('file'), save = el('save');
const progress = document.querySelector('progress'), status = el('status'), entries = el('entries');
let link, busy = false, ready = false, selected;
let ending = false;
let uploadInProgress = false;
let cursor;
const recent = el('recent');
const startIndex = el('start-index');
const lines = [];
function log(message) {
    lines.push(new Date().toISOString() + ' ' + message);
    if (lines.length > 600)
        lines.shift();
    el('log').textContent = lines.join('\n');
    el('log').scrollTop = el('log').scrollHeight;
}
function render() {
    recent.hidden = !!link || !recent.childElementCount;
    connect.hidden = !!link;
    connect.disabled = !bluetooth;
    cancel.disabled = ending;
    cancel.hidden = !link;
    cancel.textContent = busy ? 'Cancel & disconnect' : 'Disconnect';
    list.disabled = !ready || busy;
    startIndex.disabled = busy;
    button('older').disabled = list.disabled || cursor === 0;
    button('previous').disabled = list.disabled;
    upload.disabled = list.disabled || !selected;
    kind.disabled = busy;
    file.disabled = busy;
    entries
        .querySelectorAll('button')
        .forEach((b) => (b.disabled = list.disabled));
    if (!busy)
        progress.hidden = true;
}
function close(message) {
    ending = false;
    uploadInProgress = false;
    const old = link;
    link = undefined;
    cursor = undefined;
    old?.close();
    ready = busy = false;
    entries.replaceChildren();
    el('state').textContent = 'Disconnected';
    el('watch').textContent = 'Connect your watch';
    status.textContent = message;
    log(message);
    render();
}
function failed(current, e) {
    if (current !== link)
        return;
    log(e.name + ' · ' + e.message);
    const retry = ready ? ' Reconnect to retry.' : '';
    const warning = busy && ready && uploadInProgress ? ' Check the watch before repeating an upload.' : '';
    close(e.message + retry + warning);
}
async function displayRecent() {
    const allowed = await bluetooth?.getDevices?.().catch(() => undefined);
    recent.replaceChildren();
    for (const item of recentWatches()) {
        const device = allowed?.find(d => d.id === item.id);
        const row = document.createElement('div');
        const reconnect = document.createElement('button');
        reconnect.textContent = 'Reconnect ' + item.name;
        reconnect.disabled = !bluetooth;
        reconnect.onclick = () => openWatch(device);
        const forget = document.createElement('button');
        forget.className = 'forget';
        forget.textContent = 'Forget';
        forget.setAttribute('aria-label', 'Forget ' + item.name);
        forget.onclick = () => {
            forgetWatch(item.id);
            void displayRecent();
        };
        row.append(reconnect, forget);
        recent.append(row);
    }
    connect.textContent = recent.childElementCount ? 'Choose a watch' : 'Connect watch';
    render();
}
connect.onclick = () => openWatch();
async function openWatch(device) {
    if (link)
        return;
    const current = new Link(log, (e) => failed(current, e));
    link = current;
    busy = true;
    render();
    el('state').textContent = 'Connecting';
    status.textContent = 'Select your watch and complete any pairing prompts.';
    let timer;
    try {
        const name = await current.open((label) => {
            el('watch').textContent = label;
            status.textContent =
                'Discovering services and waiting for the Garmin handshake…';
            timer = window.setTimeout(() => failed(current, new Error('Connection timeout.')), 60000);
        }, device);
        if (link !== current)
            return;
        void displayRecent();
        ready = true;
        busy = false;
        el('state').textContent = 'Connected · ' + name;
        status.textContent = 'Ready. Keep this tab visible during transfers.';
        log('Session ready');
        render();
    }
    catch (e) {
        failed(current, e);
    }
    finally {
        clearTimeout(timer);
    }
}
cancel.onclick = async () => {
    const current = link;
    if (!current || ending)
        return;
    const message = busy ? 'Cancelled. Reconnect to retry.' : 'Disconnected from watch.';
    if (!ready)
        return close(message);
    ending = true;
    ready = false;
    busy = true;
    render();
    el('state').textContent = 'Disconnecting';
    status.textContent = uploadInProgress
        ? 'Stopping after the current block…'
        : 'Closing Bluetooth session…';
    log(status.textContent);
    await current.disconnect();
    if (current === link)
        close(message);
};
window.addEventListener('pagehide', () => close('Session closed.'));
async function transfer(title, run) {
    const current = link;
    if (!current || !ready || busy)
        return;
    busy = true;
    render();
    progress.hidden = false;
    progress.removeAttribute('value');
    const scanning = title.startsWith('Checking up to');
    const start = performance.now();
    let count = 0;
    status.textContent = title + '…';
    log(title);
    try {
        const result = await run((n, total) => {
            if (link !== current || ending)
                return;
            count = n;
            progress.max = total;
            progress.value = n;
            status.textContent = title + ' · ' + Math.floor((100 * n) / total) + '%';
        });
        if (link !== current || ending)
            return;
        const elapsed = performance.now() - start;
        if (scanning)
            log('Checked ' + count + ' indices');
        else
            log(count +
                ' B in ' +
                Math.round(elapsed) +
                ' ms · ' +
                (count / elapsed).toFixed(2) +
                ' kB/s');
        current.stats();
        status.textContent = result;
        busy = false;
        render();
    }
    catch (e) {
        if (!ending)
            failed(current, e);
    }
}
function offer(data, name) {
    if (save.hasAttribute('href'))
        URL.revokeObjectURL(save.href);
    save.download = name;
    save.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
    save.textContent = 'Save ' + name;
    save.hidden = false;
    save.click();
}
button('previous').onclick = () => {
    if (!startIndex.reportValidity())
        return;
    const start = startIndex.value ? startIndex.valueAsNumber : undefined;
    return transfer('Checking earlier indices', async (p) => {
        const result = await link.protocol.previous(p, start);
        if (!result) {
            if (start && start > 5)
                startIndex.value = String(start - 5);
            return 'No verified activity found at nearby unlisted indices. See diagnostics.';
        }
        startIndex.value = result.index > 1 ? String(result.index - 1) : '';
        offer(result.data, 'activity-index-' + result.index + '.fit');
        return ('Verified activity #' +
            result.index +
            ' (' +
            result.data.length +
            ' bytes). Check the recording date in a FIT reader.');
    });
};
function show(items) {
    for (const item of items) {
        if (entries.querySelector('[data-index="' + item.index + '"]'))
            continue;
        const row = document.createElement('div'), get = document.createElement('button');
        row.dataset.index = String(item.index);
        row.className = 'entry';
        row.textContent =
            (item.date?.toLocaleString() || 'Activity #' + item.index) +
                ' · ' +
                Math.ceil(item.size / 1024) +
                ' KB';
        get.textContent = 'Download';
        get.onclick = () => transfer('Downloading activity', async (update) => {
            const data = await link.protocol.download(item.index, update);
            offer(data, 'activity-' +
                (item.date?.toISOString().slice(0, 10) || 'undated') +
                '-' +
                item.index +
                '.fit');
            return 'FIT file verified. Use the save link if the download did not start.';
        });
        row.append(get);
        entries.append(row);
    }
}
button('older').onclick = () => transfer('Checking up to five earlier files', async (p) => {
    const { recent, found, next } = await link.protocol.older(p, cursor);
    cursor = next;
    show(recent);
    show(found);
    if (next === undefined)
        return 'No listed activity to start from. Choose a starting index in diagnostics.';
    return (found.length +
        ' older activities added. ' +
        (next
            ? 'Tap List older for the next five indices.'
            : 'Reached the first index.'));
});
list.onclick = () => transfer('Reading directory', async (p) => {
    cursor = undefined;
    entries.replaceChildren();
    const items = await link.protocol.list(p);
    show(items);
    return items.length
        ? items.length + ' recorded activities available.'
        : 'No activities in the legacy directory.';
});
function clearSelection() {
    file.value = '';
    selected = undefined;
    el('filename').textContent = 'No file selected';
    render();
}
function updateKind() {
    file.accept = kind.value === '6' ? '.fit,.gpx' : '.fit';
    el('course-help').hidden = kind.value !== '6';
    el('workout-help').hidden = kind.value !== '5';
    clearSelection();
}
kind.onchange = updateKind;
updateKind();
file.onchange = async () => {
    const chosen = file.files?.[0];
    const type = kind.value === '6' ? 6 : 5;
    selected = undefined;
    el('filename').textContent = 'No file selected';
    render();
    if (!chosen)
        return;
    try {
        if (chosen.size > 8 * 1024 * 1024)
            throw new Error('File exceeds 8 MiB limit');
        let data;
        let summary = chosen.name + ' · ' + chosen.size + ' B';
        if (/\.gpx$/i.test(chosen.name)) {
            if (type !== 6)
                throw new Error('Select Course to send a GPX file.');
            el('filename').textContent = 'Converting GPX…';
            const course = await convertGpx(await chosen.text(), chosen.name);
            data = course.data;
            summary = course.name + ' · ' + (course.meters / 1000).toFixed(2) + ' km · ' +
                course.count + ' points · ' + data.length + ' B FIT';
        }
        else {
            data = new Uint8Array(await chosen.arrayBuffer());
        }
        if (chosen !== file.files?.[0])
            return;
        validateFit(data, type);
        selected = { data, kind: type };
        el('filename').textContent = summary;
        render();
    }
    catch (e) {
        if (chosen === file.files?.[0])
            el('filename').textContent = e.message;
    }
};
upload.onclick = () => {
    if (!selected)
        return;
    const { data, kind: type } = selected;
    const name = type === 6 ? 'course' : 'workout';
    return transfer('Sending ' + name, async (p) => {
        uploadInProgress = true;
        await link.protocol.upload(data, p, type);
        uploadInProgress = false;
        clearSelection();
        return type === 6
            ? 'Watch acknowledged the course. Check its Courses menu.'
            : 'Watch acknowledged the workout. Check its workout list.';
    });
};
const sample = el('sample');
sample.onchange = () => {
    if (!sample.value)
        return;
    const a = document.createElement('a');
    a.href = sample.value;
    a.download = sample.value;
    a.click();
    sample.value = '';
};
button('export').onclick = () => {
    const a = document.createElement('a');
    a.download = 'gadgetpage-log-' + new Date().toISOString().replace(/:/g, '-') + '.txt';
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain' }));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};
if (!bluetooth)
    status.textContent = isSecureContext
        ? 'Web Bluetooth unavailable. Use Chrome on Android.'
        : 'Bluetooth needs HTTPS or localhost.';
log(status.textContent);
render();
async function enableOffline() {
    const offline = el('offline');
    if (!('serviceWorker' in navigator)) {
        offline.textContent = 'Offline storage unavailable';
        return;
    }
    try {
        const registration = await navigator.serviceWorker.register('./sw.js', {
            updateViaCache: 'none',
        });
        const installing = registration.installing;
        if (installing) {
            installing.addEventListener('statechange', () => {
                if (installing.state === 'redundant' && !registration.active)
                    offline.textContent = 'Offline setup failed. Reload while online.';
                if (installing.state === 'installed' && registration.active)
                    offline.textContent = 'Update ready. Close all GadgetPage tabs and reopen.';
            });
        }
        await navigator.serviceWorker.ready;
        if (!registration.waiting)
            offline.textContent = 'Available offline';
    }
    catch {
        offline.textContent = 'Offline setup failed. Reload while online.';
    }
}
void displayRecent();
void enableOffline();
