# GadgetPage

Experimental, foreground-only Garmin transfers over Web Bluetooth. Target devices are the Forerunner 920XT first and fēnix 7S second. On the 920XT firmware 10.20, the new test activity matched its USB copy byte for byte. All four legacy filter values returned one activity while USB showed 28. Direct reads at unlisted indices 41 and 39 recovered historical activities. The watch honored 128-byte range requests while reporting the full file size. Firmware 10.20 rejected the newer File Access listing with status 2 and error 201 (unknown protobuf message). The fēnix 7S remains untested.

## Run the page

Serve this directory over HTTPS, including the TypeScript source, vendor directory and license. The browser-ready JavaScript is included. Open [GadgetPage](https://roleohibachi.github.io/gadgetpage/) once while online and wait for **Available offline**. Bookmark the page or add it to your home screen. The service worker caches the page, scripts, styles, help, license and test workout. Clearing site data or browser storage eviction requires another online visit. Close all GadgetPage tabs and reopen to activate a waiting update. Opening index.html directly from disk is unreliable because it uses JavaScript modules.

For local testing with an Android phone connected by USB and authorized for ADB, run these commands from the project directory.

    adb reverse tcp:8794 tcp:8794
    python3 -m http.server 8794 --bind 127.0.0.1

Open http://localhost:8794/ in Android Chrome. USB only forwards the page in this setup. All watch transfers use BLE. A plain HTTP LAN address will not work. If hosting the page on HTTPS, no USB connection is needed.

## Transfer modes

**Activities** opens by default. Switch to **Daily monitoring** for raw FIT monitoring files (types 15, 28 and 32). The page checks each FIT stream and saves the original bytes. A file may cover part of a day. Both modes are download-only.

**Workout plans**, **Courses** and **Waypoints** support both directions. The watch decides which files appear in its Bluetooth directory. An empty list can occur even when files exist on the watch. Sending still works independently of listing. Switching modes clears the list and pending upload.

**List waypoints** reads each locations file it finds and shows individual names and coordinates. Select FIT or GPX, then **Download** beside a point or **Download all** for all currently listed points. Use **List older** if the watch has more locations files. With a single source file, **Download all** in FIT preserves the original bytes. Individual FIT files, combined FIT files from multiple sources and GPX exports include names, coordinates and available elevation. Unsupported records can be saved in their original FIT file. Conversion stays in the browser.

Sending **Waypoints** is experimental. Back up existing saved locations before testing. Enter decimal latitude and longitude separated by a comma, such as `40.064,-82.347`, and an optional name. Or choose a GPX file containing waypoint elements (`wpt`) or a FIT locations file (type 8). Conversion runs offline. It keeps coordinates, names up to 15 UTF-8 bytes and optional elevation. It discards symbols, descriptions and import settings, and requests append mode following the [Garmin developer forum discussion](https://forums.garmin.com/developer/fit-sdk/f/discussion/291743/read-and-write-locations-fit/1575237). Use distinct short names and up to 1,000 points per file. Watch limits and handling of duplicate names may vary. Check the watch after sending.

The footer and exported log show the first ten characters of the same offline build hash. Include this ID when reporting a problem.

## Linux Chrome pairing

On the Forerunner 920XT with firmware 10.20, Chrome showed “paired” before Linux had saved a bond. The following sequence succeeded on the test PC.

1. Disconnect the phone and put the watch in Settings → Bluetooth → Pair Mobile Device.
2. Pair through Linux Bluetooth settings or bluetoothctl. Enter the watch passcode and verify that bluetoothctl info for the watch shows both Paired and Bonded as yes.
3. While the watch is waiting for Garmin Connect, click **Connect watch** and choose the watch. GadgetPage automatically sends the setup messages on its first successful handshake with each watch.
4. Tap **List activities**. The test watch acknowledged setup and returned one activity and five monitoring files.

Multi-Link registration returned status 2 before OS pairing and status 0 after bonding. The completion events follow registration. A later connection succeeded without repeating setup on the 920XT.

## First hardware checks

1. Begin with the 920XT. Record its firmware, Android version and Chrome version. Disconnect competing companion apps temporarily. Keep existing bonds intact. Put the watch in phone pairing mode if it is not visible.
2. Tap **Connect watch**, select only the intended Garmin and handle any Android pairing prompt. The chooser allows all nearby devices because older watches may omit service advertisements. Access is requested only for the three Garmin transfer services. Service, characteristic and descriptor discovery appears under **Diagnostics**.
3. Wait for Connected. Tap **List activities** and download a small, known activity. Verify the saved file in an independent FIT reader and check that the activity remains on the watch. If the browser suppresses automatic saving, tap the save link.
4. Disconnect, reconnect, repeat, then interrupt a download with **Cancel & disconnect**. Reconnect and retry from the beginning. Compare behavior with a companion app active. Export the log after each test. Record the elapsed time, bytes and rate. Notification lengths are observations, not measurements of negotiated MTU.
5. Only after read tests succeed, choose a known compatible, disposable structured workout FIT file. **Send to watch** writes a new file. Verify the name and steps and start the workout on the watch. Acknowledgement alone does not establish that the workout is usable. Interrupted uploads can leave a partial or duplicate file. Inspect the watch before retrying.
6. Repeat on the fēnix 7S. Compare the selected transport, directory contents and throughput. If a session fails, keep the diagnostic log and note the last action and any watch prompt. Review logs for identifying information before sharing. They contain timestamps, identifiers for services and product model, firmware, sizes, status codes and browser errors, without raw FIT or Bluetooth packet contents.

Keep the tab visible and the screen awake. Cancel waits for the current upload block, closes the Multi-Link channel and stops notifications before disconnecting. After six seconds the browser disconnects even if cleanup is still pending. Check the watch for a partial file before retrying. Android can retain pairing and browser permissions. Files and diagnostics stay in page memory until reload or page disposal, apart from downloads you save.

## Protocol and limits

- src/ble.ts discovers characteristics within each service. It prefers plain Multi-Link, then GFDI V1 and V0. It also handles single-characteristic Multi-Link watches.
- src/garmin.ts runs one operation at a time, handling device information, capability negotiation, supported file types and the legacy directory transfer protocol. Writes are serialized, with 19 bytes of framed data plus a one-byte channel for Multi-Link. There is no MTU probing or automatic replay. A stalled write times out after 12 seconds and a missing protocol response after 20 seconds.
- src/wire.ts implements COBS, packet and running CRCs, directory parsing and FIT checks. File checks cover header, size, CRC and file_id type, not every record or sport-specific constraint. Limits are 64 MiB per download and 8 MiB per upload.
- GadgetPage sends pair, sync and setup completion events after the first handshake for each watch in this browser. The page stores up to three recent watch names and browser-issued IDs in local storage. Reconnect uses an existing browser grant when available and otherwise opens the chooser. Forget clears the local entry and makes the next connection repeat setup. Clearing site data, changing origins or dropping off the list also repeats setup. If storage is blocked, the list lasts for the current tab session. Browser permissions and system bonds are managed separately. No file deletion, archive flags, watch settings or time updates are sent. Initial vendor onboarding may still be needed. The browser and OS manage Bluetooth bonding.
- Reliable Multi-Link, full protobuf file sync, calendar scheduling, chained activity FIT files, ANT+, USB watch transfer and background sync are outside this prototype. A watch requiring newer sync may report an empty or incomplete directory. Stock iOS Safari lacks Web Bluetooth.

If the watch lists no matches, the page automatically searches up to 20 unlisted headers, stopping after a group of five with a match. On the 920XT it checks index 10 first for waypoints and verifies the file type. This is a hint based on one watch. If it misses, normal scanning continues.

With up to 100 checks left, **List all** finishes the search in one tap. For larger ranges, **List older** reads another group and offers **List all (slow)** if more than 100 remain. Full scans include gaps between listed files and up to four indices above the highest listed FIT index. The watch does not advertise an absolute upper bound for hidden files. Use **Cancel & disconnect** to stop.

**Download all (ZIP)** saves the currently listed activities, monitoring files, workout plans or courses in a single archive. Finish listing first to include older files. Each FIT file is transferred and verified separately, then stored unchanged without compression. Keep the page visible during long transfers. If a later file fails while connected, the page offers the completed files as a partial ZIP. The browser needs enough local storage for the archive. ZIP64 is unsupported.

On the 920XT, a Bluetooth locations download lacked a recently added point until after a USB connection. The next download matched the USB file byte for byte. If a saved point is missing, try connecting and safely ejecting the watch over USB before downloading again.

The search starts below the lowest matching index. If the watch lists no matches, the first scan starts four indices above the highest listed FIT index and works backwards. Index zero is reserved for the directory. For uploads, the first scan also checks the last acknowledged slot for that mode in this connection. The watch may move or merge imported files and reuse the slot.

The scan requests 128-byte headers and retries with 64 or 32 bytes if the watch reports that the range exceeds the file. Matches use the FIT file ID and creation time. File sizes for chained monitoring files may reflect just the first stream. Download checks the full file. In Diagnostics, **Scan from index** lets you choose a starting point in any mode except Activities, which has a separate full-file check.

**Try earlier indices** reads the directory and tries up to five preceding indices below the lowest listed activity index, skipping listed files. Enter a starting index to resume manually. After a successful transfer the field advances to the next lower index. It stops at the first verified activity and offers the file for download. Index order does not establish recording date. Compare the result with a known recording. Other file types are discarded in memory.

## Development

Use Node 18 or later. Run npm install and npm test to rebuild js/ and run the in-memory peripheral tests. Run npm run build after editing any cached asset and commit js/ and sw.js. The build hashes the files to version the offline cache. The simulated GATT server in test/watch.js exercises both transports, but shares framing code with the client. Only hardware tests can confirm interoperability.

## Diagnostics

Open **Diagnostics** and choose **Save a test file** to download a workout, GPX course or FIT course. The selection resets after each download. **Export log** saves the current log locally.

## GPX conversion

The offline FIT encoder in vendor/fit-route/ comes from [FIT Route](https://github.com/tbsmark86/fit-route/tree/9249e991a264b436703c951233713316a1f9a575/public/js/fit), copyright 2019 Nick Holloway. Keep its [MIT notice](vendor/fit-route/LICENCE) with the four JavaScript files. GadgetPage supplies its own GPX reader and course assembly in src/course.ts.

## License and source

GadgetPage is distributed under AGPL-3.0-or-later. See [LICENSE](LICENSE). Get the [complete source and build instructions](https://github.com/roleohibachi/gadgetpage) or [download the source archive](https://github.com/roleohibachi/gadgetpage/archive/refs/heads/main.zip). This directory includes the corresponding TypeScript source, tests, package.json and tsconfig.json. Keep them available alongside the compiled page when distributing or hosting it.

Modified 2026-12-29. GadgetPage ports the Android code to browser TypeScript, adds direct reads of historical FIT files and provides offline caching. The TypeScript port adapts the Garmin protocol implementation in Gadgetbridge, including GarminSupport, CommunicatorV1/V2, CobsCoDec, ChecksumCalculator, FileTransferHandler and Garmin message classes.

https://codeberg.org/Freeyourgadget/Gadgetbridge/src/branch/master/app/src/main/java/nodomain/freeyourgadget/gadgetbridge/service/devices/garmin

Upstream notices for the adapted code include

- Copyright (C) 2023-2024 Petr Kadlec
- Copyright (C) 2024-2026 Daniele Gobbetti, José Rebelo, kuhy, Thomas Kuehne
- Copyright (C) 2024-2026 Daniele Gobbetti, Vadim Radu, Thomas Kuehne
- Copyright (C) 2024-2026 Daniele Gobbetti, beautiful_orca, Thomas Kuehne
- Copyright (C) 2024-2026 Daniele Gobbetti, José Rebelo, Thomas Kuehne
- Copyright (C) 2024-2026 Daniele Gobbetti, Thomas Kuehne
- Copyright (C) 2024-2026 José Rebelo, Thomas Kuehne
- Copyright (C) 2026 Thomas Kuehne

This software is provided without warranty. See LICENSE for the full terms.

## Sending files

Under **Transfer**, choose **Workout plans** for a structured FIT workout (file ID type 5) or **Courses** for a FIT route (type 6). You can also choose a GPX track or route under **Courses**. The browser converts it to FIT locally and displays the name, distance and point count. Choose one continuous track or route. When the file has both, the track supplies the geometry. Conversion includes elevation when available and uses estimated timing at 3 m/s with a minimum of one second per point. It skips waypoints, turn directions and pacing. TCX needs conversion first. Changing the selection clears the chosen file. The page checks the FIT file ID, size and CRC before requesting a slot.

For a first course test, save the included gp-course.fit, select **Courses**, choose the saved file and send it. Look for **GP Test 1km** in the Courses menu and verify its distance. This synthetic out-and-back track at the equator is for testing the transfer only. It was generated and decoded using Garmin's FIT SDK. Course upload succeeded on the 920XT with all 381 bytes acknowledged. Under **Diagnostics → Save a test file**, select **GPX course** to try a similar route named GPX Test 1km.

## Workout transfer test

The included gp-test.fit was generated with Garmin FIT SDK 21.223.0. It contains a running workout named GP Test 1min with one 60-second step and an open target. Save it locally, select the file and tap Send to watch. Check for the name and duration under Training → My Workouts. The 920XT advertised activity and monitoring types only during the directory handshake. The user confirmed a successful GP Test 1min upload over BLE on the 920XT despite that limited file type list.

### Share a FIT file on Android

Install GadgetPage from Chrome while online and wait for **Available offline**. Share a FIT workout, course, or locations file from another app and choose GadgetPage. The file stays on the device, is checked, and is prepared for transfer; connect the watch and tap **Send to watch**. Sharing also works offline after installation. Availability in the share sheet depends on the sending app and its file type; use the file picker if GadgetPage is not offered.
