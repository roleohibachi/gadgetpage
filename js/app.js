// SPDX-License-Identifier: AGPL-3.0-or-later
import { bluetooth, Link, recentWatches, forgetWatch } from './ble.js';
import { FitZip } from './zip.js';
import { build } from './build.js';
import { coordinates, locations, readLocations, waypointGpx } from './locations.js';
import { convertGpx, waypoints } from './course.js';
import { validateFit } from './wire.js';
const el = (id) => document.getElementById(id);
const button = (id) => el(id);
const connect = button('connect'), cancel = button('cancel'), list = button('list'), upload = button('upload');
const titles = { 4: 'activities', 5: 'workouts', 6: 'courses', 8: 'waypoints', 32: 'monitoring files' };
const prefixes = { 4: 'activity', 5: 'workout', 6: 'course', 8: 'waypoints', 32: 'monitoring' };
const mode = () => Number(kind.value);
const coords = el('coords');
const pointName = el('point-name');
const kind = el('kind'), file = el('file'), save = el('save');
const progress = document.querySelector('progress'), status = el('status'), entries = el('entries');
let link, busy = false, ready = false, selected;
let ending = false;
let uploadInProgress = false;
let cursor;
const checked = new Set();
function resetSearch() {
    cursor = undefined;
    checked.clear();
    button('all').hidden = true;
    button('older').textContent = 'List older';
}
const recent = el('recent');
const startIndex = el('start-index');
el('build').textContent = 'Build ' + build;
const lines = ['GadgetPage build ' + build];
function log(message) {
    lines.push(new Date().toISOString() + ' ' + message);
    if (lines.length > 600)
        lines.splice(1, 1);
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
    button('all').disabled = list.disabled;
    button('previous').disabled = list.disabled;
    upload.disabled = list.disabled || !selected;
    coords.disabled = pointName.disabled = kind.disabled = busy;
    file.disabled = busy;
    button('zip').disabled = list.disabled;
    button('download-all').disabled = list.disabled;
    waypointFormat.disabled = busy;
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
    resetSearch();
    old?.close();
    ready = busy = false;
    const partial = !save.hidden && save.download.endsWith('-partial.zip');
    clearEntries();
    save.hidden = !partial;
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
    recent.replaceChildren();
    for (const item of recentWatches()) {
        const row = document.createElement('div');
        const reconnect = document.createElement('button');
        reconnect.textContent = 'Reconnect ' + item.name;
        reconnect.disabled = !bluetooth;
        reconnect.onclick = async () => {
            if (link || reconnect.disabled)
                return;
            reconnect.disabled = true;
            try {
                if (!bluetooth?.getDevices) {
                    log('Remembered watch lookup unavailable in this browser');
                }
                else {
                    const allowed = await bluetooth.getDevices();
                    const device = allowed.find(d => d.id === item.id);
                    log('Remembered watch lookup returned ' + allowed.length + ' permitted device(s); match ' + (device ? 'found' : 'not found'));
                    if (device)
                        return void openWatch(device);
                }
            }
            catch (e) {
                log('Remembered watch lookup failed: ' + e.name);
            }
            finally {
                reconnect.disabled = !bluetooth;
            }
            status.textContent = 'Chrome needs you to select the watch again. Choose a watch below.';
        };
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
async function transfer(title, run, scanning = false) {
    const current = link;
    if (!current || !ready || busy)
        return;
    busy = true;
    render();
    progress.hidden = false;
    progress.removeAttribute('value');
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
            status.textContent = scanning
                ? 'Searching for ' + titles[mode()] + ' · checked ' + n + ' of up to ' + total
                : title + ' · ' + Math.floor((100 * n) / total) + '%';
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
    save.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type: name.endsWith('.gpx') ? 'application/gpx+xml' : 'application/octet-stream' }));
    save.textContent = 'Save ' + name;
    save.hidden = false;
    save.click();
}
button('previous').onclick = () => {
    if (!startIndex.reportValidity())
        return;
    if (mode() !== 4)
        return scan(startIndex.valueAsNumber);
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
const waypointFormat = el('waypoint-format');
const waypointFiles = new Map();
function clearEntries() {
    listedFiles.clear();
    button('zip').hidden = true;
    waypointFiles.clear();
    entries.replaceChildren();
    el('waypoint-tools').hidden = true;
    save.hidden = true;
}
function exportPoints(points, filename, original) {
    try {
        const format = waypointFormat.value;
        const data = format === 'gpx' ? waypointGpx(points) : original ?? locations(points).data;
        offer(data, filename + '.' + format);
    }
    catch (e) {
        status.textContent = e.message;
    }
}
waypointFormat.onchange = () => { save.hidden = true; };
button('download-all').onclick = () => {
    const files = Array.from(waypointFiles.values());
    exportPoints(files.flatMap(f => f.points), 'waypoints', files.length === 1 ? files[0].data : undefined);
};
async function loadWaypoints(items) {
    const current = link;
    for (const { index } of items) {
        if (waypointFiles.has(index) || entries.querySelector('[data-raw="' + index + '"]'))
            continue;
        const data = await current.protocol.download(index, (n, total) => {
            if (current !== link || ending)
                return;
            progress.max = total;
            progress.value = n;
            status.textContent = 'Reading waypoints… ' + Math.floor(100 * n / total) + '%';
        }, 8);
        if (current !== link || ending)
            return;
        let points;
        try {
            points = readLocations(data);
        }
        catch {
            // Keep the original accessible even when a watch uses unfamiliar records.
            const raw = document.createElement('button');
            raw.dataset.raw = String(index);
            raw.textContent = 'Save unsupported FIT #' + index;
            raw.onclick = () => offer(data, 'waypoints-' + index + '.fit');
            entries.append(raw);
            continue;
        }
        waypointFiles.set(index, { data, points });
        log('Read ' + points.length + ' waypoints from #' + index);
        for (const [i, point] of points.entries()) {
            const row = document.createElement('div');
            row.className = 'entry';
            row.dataset.index = String(index);
            const label = document.createElement('div');
            label.className = 'point';
            const name = point.name || 'Point ' + (i + 1);
            label.textContent = name;
            const position = document.createElement('small');
            const mapLink = document.createElement('a');
            mapLink.href = 'geo:' + point.lat.toFixed(6) + ',' + point.lon.toFixed(6);
            mapLink.textContent = point.lat.toFixed(6) + ', ' + point.lon.toFixed(6);
            position.append(mapLink);
            label.append(position);
            const get = document.createElement('button');
            get.textContent = 'Download';
            get.setAttribute('aria-label', 'Download ' + name);
            get.onclick = () => exportPoints([point], 'waypoint-' + name.replace(/[^\p{L}\p{N} _-]/gu, '_'));
            row.append(label, get);
            entries.append(row);
        }
    }
    const count = entries.querySelectorAll('.point').length;
    el('waypoint-tools').hidden = count === 0;
    return count;
}
const listedFiles = new Map();
function fitFilename(item) {
    const day = item.date?.toISOString().slice(0, 10) || 'undated';
    return prefixes[mode()] + '-' + day + '-' + item.index + '.fit';
}
button('zip').onclick = () => {
    const items = Array.from(listedFiles.values());
    if (!items.length)
        return;
    const name = mode() === 32 ? 'monitoring' : titles[mode()];
    return transfer('Downloading ' + items.length + ' ' + name, async (update) => {
        const current = link;
        const archive = new FitZip();
        let done = 0;
        let total = items.reduce((sum, item) => sum + item.size, 0);
        try {
            for (const item of items) {
                if (ending || current !== link)
                    throw new Error('Cancelled');
                const data = await current.protocol.download(item.index, (n, size) => update(done + n, total - item.size + size), item.kind);
                archive.add(fitFilename(item), data, item.date);
                total += data.length - item.size;
                done += data.length;
            }
        }
        catch (error) {
            if (!archive.count || current !== link)
                throw error;
            offer(archive.finish(), name + '-partial.zip');
            throw new Error(error.message + ' Offered ' + archive.count + ' verified files in a partial ZIP.');
        }
        offer(archive.finish(), name + '.zip');
        return archive.count + (archive.count === 1 ? ' FIT file' : ' FIT files') + ' verified and bundled in ZIP.';
    });
};
function show(items) {
    for (const item of items) {
        if (listedFiles.has(item.index))
            continue;
        listedFiles.set(item.index, item);
        button('zip').hidden = false;
        button('zip').textContent = 'Download all (ZIP · ' + listedFiles.size + ')';
        const row = document.createElement('div'), get = document.createElement('button');
        const label = prefixes[mode()];
        row.dataset.index = String(item.index);
        row.className = 'entry';
        row.textContent =
            (item.date?.toLocaleString() || label + ' #' + item.index) +
                ' · ' +
                Math.ceil(item.size / 1024) +
                ' KB';
        get.textContent = 'Download';
        get.onclick = () => transfer('Downloading ' + label, async (update) => {
            const data = await link.protocol.download(item.index, update, item.kind);
            offer(data, fitFilename(item));
            return 'FIT file verified. Use the save link if the download did not start.';
        });
        row.append(get);
        row.dataset.time = String(item.date?.getTime() ?? 0);
        const before = Array.from(entries.children).find(other => Number(other.getAttribute('data-time')) < Number(row.dataset.time));
        entries.insertBefore(row, before ?? null);
    }
}
button('older').onclick = () => scan(cursor, 'older');
button('all').onclick = () => scan(cursor, 'all');
list.onclick = () => scan(undefined, 'initial');
function scan(start, action = 'manual') {
    const initial = action === 'initial';
    const title = (initial ? 'Listing ' : 'Searching earlier files for ') + titles[mode()];
    return transfer(title, async (p) => {
        if (initial || action === 'manual')
            resetSearch();
        if (initial)
            clearEntries();
        const { recent, found, next, remaining } = await link.protocol.older(p, start, mode(), action, checked);
        cursor = !remaining ? 0 : next;
        const finish = remaining > 0 && remaining <= 100;
        if (finish && next === 0)
            cursor = undefined;
        button('older').textContent = finish ? 'List all' : 'List older';
        button('all').hidden = remaining <= 100 || (action !== 'older' && next !== 0);
        if (mode() === 8) {
            const count = await loadWaypoints([...recent, ...found]);
            if (count && entries.querySelector('[data-raw]'))
                return 'Download all includes decoded points only. Save unsupported files separately.';
            if (count)
                return count + (count === 1 ? ' waypoint available.' : ' waypoints available.');
            if (entries.childElementCount)
                return 'Unable to split the file. Save the original FIT instead.';
            if (waypointFiles.size)
                return 'The saved locations file is empty.';
        }
        else {
            show(recent);
            show(found);
        }
        if (initial && recent.length)
            return recent.length + (recent.length === 1 ? ' FIT file available.' : ' FIT files available.');
        const result = found.length === 1 ? '1 matching file found. ' :
            found.length ? found.length + ' matching files found. ' : 'No matches in this search. ';
        if (next === undefined)
            return result + 'Choose a starting index in Diagnostics to search further.';
        if (remaining)
            return result + 'Tap ' + button(cursor === 0 ? 'all' : 'older').textContent + ' to continue.';
        if (!next && mode() === 8 && !entries.childElementCount)
            return 'No waypoint file found through index 1. The watch may store saved locations separately.';
        return result + 'Reached the first index.';
    }, true);
}
function clearSelection() {
    file.value = coords.value = pointName.value = '';
    selected = undefined;
    el('filename').textContent = 'No file selected';
    render();
}
function updateKind() {
    resetSearch();
    clearEntries();
    const type = mode();
    el('send').hidden = type === 4 || type === 32;
    startIndex.value = '';
    startIndex.required = type !== 4;
    startIndex.placeholder = type === 4 ? 'Auto' : 'Index';
    startIndex.max = type === 4 ? '65534' : '65535';
    button('previous').textContent = type === 4 ? 'Try earlier indices' : 'Scan from index';
    list.textContent = 'List ' + titles[type];
    el('download-help').textContent = type === 8
        ? 'Save one point or all listed points. Recent changes may only appear after a USB connection.'
        : type === 4
            ? 'Save original FIT files from your watch.'
            : 'Save original FIT files. Some watches only list new or unsynced files.';
    file.accept = kind.value === '5' ? '.fit' : '.fit,.gpx';
    el('manual').hidden = el('location-help').hidden = kind.value !== '8';
    el('course-help').hidden = kind.value !== '6';
    el('workout-help').hidden = kind.value !== '5';
    clearSelection();
}
kind.onchange = updateKind;
updateKind();
coords.oninput = pointName.oninput = () => {
    file.value = '';
    selected = undefined;
    try {
        const result = locations([coordinates(coords.value, pointName.value)]);
        selected = { data: result.data, kind: 8 };
        el('filename').textContent = result.summary;
    }
    catch (e) {
        el('filename').textContent = e.message;
    }
    render();
};
file.onchange = async () => {
    coords.value = pointName.value = '';
    const chosen = file.files?.[0];
    const type = mode();
    if (type === 4 || type === 32)
        return;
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
        if (type === 8) {
            const points = /\.gpx$/i.test(chosen.name)
                ? waypoints(await chosen.text())
                : readLocations(new Uint8Array(await chosen.arrayBuffer()));
            const result = locations(points);
            data = result.data;
            summary = result.summary;
        }
        else if (/\.gpx$/i.test(chosen.name)) {
            if (type !== 6)
                throw new Error('Select Courses or Waypoints for GPX.');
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
    const name = type === 8 ? 'saved locations' : type === 6 ? 'course' : 'workout';
    return transfer('Sending ' + name, async (p) => {
        uploadInProgress = true;
        await link.protocol.upload(data, p, type);
        uploadInProgress = false;
        resetSearch();
        clearSelection();
        if (type === 8) {
            clearEntries();
            return 'Watch acknowledged the file. Check Saved Locations.';
        }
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
async function receiveShare() {
    const url = new URL(location.href);
    const id = url.searchParams.get('share');
    const error = url.searchParams.get('shareError');
    if (!id && !error)
        return;
    url.searchParams.delete('share');
    url.searchParams.delete('shareError');
    history.replaceState(null, '', url.href);
    kind.value = '5';
    updateKind();
    if (error) {
        el('filename').textContent = error === 'large' ? 'File exceeds 8 MiB limit' : 'Could not receive the shared file. Try choosing it manually.';
        return;
    }
    try {
        if (!id || !/^[0-9a-f-]{36}$/i.test(id))
            throw new Error('Invalid share');
        const scope = new URL('./', location.href).href;
        const cache = await caches.open('gadgetpage-shares-' + scope);
        const key = new URL('shared/' + id, scope).href;
        const response = await cache.match(key);
        if (!response)
            throw new Error('Shared file is no longer available');
        await cache.delete(key);
        const data = new Uint8Array(await response.arrayBuffer());
        const name = decodeURIComponent(response.headers.get('X-File-Name') || 'shared.fit');
        let type;
        for (const candidate of [5, 6, 8]) {
            try {
                validateFit(data, candidate);
                type = candidate;
                break;
            }
            catch { /* Try another FIT type. */ }
        }
        if (!type)
            throw new Error('This is not a valid FIT workout, course, or locations file.');
        kind.value = String(type);
        updateKind();
        const transfer = new DataTransfer();
        transfer.items.add(new File([data], name, { type: 'application/octet-stream' }));
        file.files = transfer.files;
        await file.onchange?.(new Event('change'));
    }
    catch (e) {
        el('filename').textContent = e.message || 'Could not receive the shared file.';
    }
}
void displayRecent();
void enableOffline();
void receiveShare();
