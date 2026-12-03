# 🛰️ Sentinel: multi-camera incident monitor in the browser

Sentinel turns any browser into a small video-monitoring console. It runs **object detection** on each feed, follows people and bags with a **multi-object tracker**, evaluates **zone rules** (intrusion, loitering, falls, crowding, unattended bags), and routes incidents into an **operator alert queue** with snapshots, acknowledge/dismiss/escalate actions and an exportable audit log.

Everything runs locally: frames never leave the machine, and there is no server or API key.

**Live demo:** https://kenkaneki132.github.io/sentinel/ (opens with a simulated lobby camera that triggers every rule in about 60 seconds)

> **Why I built this:** A few packages went missing from my apartment building's lobby. The building had cameras, but nobody watches hours of footage, so the recordings only helped after the fact, if at all. I wanted to see how far a single browser tab could go as the "someone watching": flag the moments worth a look, explain why each alert fired, and do it without sending a single frame to a cloud service. Sentinel is that experiment, with privacy (on-device inference, person pixelation) and testable rules as the main goals.

## Features

| | |
|---|---|
| 🎥 **Sources** | Simulated camera (deterministic scripted scene), webcam, or any video file. Several feeds at once in a grid. |
| 🧠 **Detection** | `Xenova/yolos-tiny` (COCO) via transformers.js, in a **Web Worker** with automatic fallback to the main thread if the worker backend stalls. |
| 🔗 **Tracking** | SORT-style greedy IoU tracker with stable IDs, per-track history and speed estimates (`src/tracker.js`). |
| 📐 **Zones** | Draw polygons on any feed: *restricted* zones alert on entry, *watch* zones alert on loitering. Saved per camera. |
| 🚨 **Rules** | Intrusion · loitering · **fall detection** (upright → horizontal posture sustained) · crowding · **unattended bag** (stationary with no person nearby). Thresholds are adjustable live. |
| 📋 **Alert queue** | Dedupes repeated events into one incident, applies cooldowns, sorts by severity, attaches a snapshot, and plays a sound for high/critical alerts. |
| 🧾 **Audit log** | Every create / acknowledge / dismiss / escalate is recorded; export everything as JSON. |
| 🕶 **Privacy mode** | People are pixelated on screen; inference stays on-device. |

## Architecture

```
src/
  tracker.js           Tracker (IoU matching, track lifecycle, history), iou(), speed()
  rules.js             evaluate(tracks, zones, t, state, config) → events; pointInPolygon()
  alerts.js            AlertManager: dedupe, cooldown, severity queue, operator actions, audit log
  simulator.js         deterministic scripted scene + zones (exercises every rule)
  detector.worker.js   transformers.js object detection off the main thread
  app.js               camera tiles, zone editor, render loop, panels
test/sentinel.test.js  15 tests (node:test, zero dependencies)
```

Per frame: **detections → tracker → rules → alert manager → UI**. The rules engine is pure, with time and state passed in, so it's unit-testable and deterministic.

## Run it on a new machine

**Requirements:** a recent Chrome or Edge (the browsers it was tested in), any static web server, and **Node.js 20+** for the tests. There is no `npm install`, no API key and no build step: the app is plain HTML and JavaScript, and it loads [transformers.js](https://github.com/huggingface/transformers.js) 3.8.1 from the jsDelivr CDN.

```bash
git clone https://github.com/kenkaneki132/sentinel.git
cd sentinel
npx serve .                 # or: python -m http.server 8080
# open the address it prints
npm test                    # 15 tests (node:test), zero dependencies
```

The first run downloads the object-detection model and caches it. Webcams need `localhost` or HTTPS; the built-in sample clips work anywhere.

**Deploy:** push to GitHub and set *Settings → Pages → Source: GitHub Actions*. `.github/workflows/pages.yml` runs the tests on every push and pull request and publishes the folder when they pass.

## Tests

`node --test` covers IoU, ID persistence and greedy matching for crossing neighbors, track expiry, speed, point-in-polygon, each rule's thresholds and negative cases (e.g. someone lying down from the start is *not* a fall; a bag with its owner nearby is *not* unattended), alert dedupe, cooldown, severity ordering and the audit log. It also runs **an end-to-end check** that drives the simulated 60-second scenario through the tracker, rules and alert manager and asserts that every rule fires at its scripted time.

## Limitations and honest notes

- YOLOS-tiny is a small COCO detector. It is good enough for a demo, not a certified safety system. Fall detection uses a posture heuristic, not a pose model.
- In the embedded browser I tested with, the model **loaded** inside the Web Worker but **inference never returned**. Sentinel detects the stall and switches to main-thread inference automatically. Detection itself was verified on frames through the main-thread path (YOLOS returned the expected COCO objects); I could not test a live webcam in that environment.

## License

MIT
