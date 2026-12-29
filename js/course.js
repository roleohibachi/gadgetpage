// SPDX-License-Identifier: AGPL-3.0-or-later
import { FITEncoder } from '../vendor/fit-route/encoder.js';
import { check } from './wire.js';
function children(parent, name) {
    return Array.from(parent.children).filter((child) => child.localName === name && child.namespaceURI === parent.namespaceURI);
}
function coordinate(value, max, label) {
    const n = Number(value);
    check(value?.trim() && Number.isFinite(n) && Math.abs(n) <= max, 'Invalid GPX ' + label);
    return n;
}
function point(node) {
    const lat = coordinate(node.getAttribute('lat'), 90, 'latitude');
    const lon = coordinate(node.getAttribute('lon'), 180, 'longitude');
    const raw = children(node, 'ele')[0]?.textContent?.trim();
    const elevation = raw ? Number(raw) : undefined;
    check(elevation === undefined ||
        (Number.isFinite(elevation) && elevation >= -500 && elevation <= 12606), 'Invalid GPX elevation');
    return { lat, lon: lon === 180 ? -180 : lon, elevation };
}
function distance(a, b) {
    const rad = Math.PI / 180;
    const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
        Math.cos(a.lat * rad) *
            Math.cos(b.lat * rad) *
            Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}
export function shortName(raw) {
    let name = '';
    const encoder = new TextEncoder();
    for (const c of raw.trim().replace(/\s+/g, ' ')) {
        if (encoder.encode(name + c).length > 15)
            break;
        name += c;
    }
    return name.trim();
}
function parseGpx(xml) {
    check(!/<!DOCTYPE/i.test(xml), 'GPX documents with a DOCTYPE are unsupported');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const root = doc.documentElement;
    check(root.localName === 'gpx' && !doc.getElementsByTagName('parsererror').length, 'Invalid GPX file');
    return root;
}
export function waypoints(xml) {
    const nodes = children(parseGpx(xml), 'wpt');
    check(nodes.length, 'Choose GPX waypoints (wpt). For tracks or routes choose Courses.');
    return nodes.map(node => ({
        ...point(node), name: children(node, 'name')[0]?.textContent || '',
    }));
}
export async function convertGpx(xml, filename) {
    const root = parseGpx(xml);
    const tracks = children(root, 'trk');
    const paths = tracks.length ? tracks : children(root, 'rte');
    check(paths.length, 'Choose a GPX track or route with at least two points.');
    check(paths.length === 1, 'Export one track or route per GPX file.');
    const path = paths[0];
    const points = [];
    if (tracks.length) {
        for (const segment of children(path, 'trkseg')) {
            const nodes = children(segment, 'trkpt');
            if (!nodes.length)
                continue;
            if (points.length)
                check(distance(points[points.length - 1], point(nodes[0])) < 1, 'This track has disconnected segments. Export a continuous track.');
            for (const node of nodes)
                points.push(point(node));
        }
    }
    else {
        for (const node of children(path, 'rtept'))
            points.push(point(node));
    }
    const rawName = children(path, 'name')[0]?.textContent?.trim() ||
        filename.replace(/\.gpx$/i, '');
    return encodeCourse(points, rawName);
}
export async function encodeCourse(points, rawName) {
    check(points.length >= 2, 'The course needs at least two points.');
    const name = shortName(rawName) || 'GPX course';
    const start = Math.floor(Date.now() / 1000) * 1000;
    let meters = 0;
    // Use a constant 3 m/s for course timing, independent of the source recording.
    let elapsed = 0;
    const records = points.map((p, i) => {
        if (i) {
            meters += distance(points[i - 1], p);
            elapsed = Math.max(elapsed + 1, Math.round(meters / 3));
        }
        return {
            timestamp: start + 1000 * elapsed,
            position_lat: p.lat,
            position_long: p.lon,
            distance: meters,
            altitude: p.elevation,
        };
    });
    check(meters >= 0.01 && meters < 42949672, 'Course length is outside the FIT range.');
    check(elapsed < 4294967, 'Course duration exceeds the FIT limit.');
    const last = records[records.length - 1];
    const encoder = new FITEncoder();
    encoder.writeFileId({ type: 'course', time_created: start });
    encoder.writeCourse({ name });
    encoder.writeLap({
        timestamp: last.timestamp,
        start_time: start,
        start_position_lat: points[0].lat,
        start_position_long: points[0].lon,
        end_position_lat: last.position_lat,
        end_position_long: last.position_long,
        total_timer_time: (last.timestamp - start) / 1000,
        total_distance: meters,
    });
    encoder.writeEvent({
        timestamp: start,
        event: 'timer',
        event_type: 'start',
        event_group: 0,
    });
    for (const record of records)
        encoder.writeRecord(record);
    encoder.writeEvent({
        timestamp: last.timestamp,
        event: 'timer',
        event_type: 'stop_disable_all',
        event_group: 0,
    });
    const data = new Uint8Array(await encoder.blob.arrayBuffer());
    return { data, name, meters, count: points.length };
}
