import { Tracker } from './tracker.js';
import { evaluate, DEFAULT_CONFIG, PERSON, BAGS } from './rules.js';
import { AlertManager } from './alerts.js';
import { simulate, SIM_ZONES } from './simulator.js';

const TRANSFORMERS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const MODEL = 'Xenova/yolos-tiny';
const WATCHED = new Set([PERSON, ...BAGS]);
const DETECT_EVERY_MS = 500;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const config = { ...DEFAULT_CONFIG };
const alerts = new AlertManager({ cooldownMs: 20000 });
const cameras = [];
let alertsVersion = 0;

// ── model (runs in a Web Worker) ─────────────────────────────────────────────
let worker, workerReady, reqId = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./detector.worker.js', import.meta.url), { type: 'module' });
  workerReady = new Promise((resolve) => {
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') $('#model').textContent = `Downloading model ${(data.loaded / 1048576).toFixed(1)} / ${(data.total / 1048576).toFixed(1)} MB…`;
      else if (data.type === 'ready') { $('#model').textContent = 'Model ready (running in a Web Worker).'; resolve(); }
      else if (data.type === 'result') { pending.get(data.id)?.resolve(data.detections); pending.delete(data.id); }
      else if (data.type === 'error') {
        $('#model').textContent = '⚠ ' + data.message;
        if (data.id != null) { pending.get(data.id)?.reject(new Error(data.message)); pending.delete(data.id); }
      }
    };
  });
  $('#model').textContent = 'Loading model…';
  worker.postMessage({ type: 'load' });
  return worker;
}
// Some embedded browsers load the model in a worker but never finish inference there.
// If the worker stalls, Sentinel terminates it and falls back to main-thread inference.
let backend = 'worker', mainDetector, workerAnswered = false;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
async function mainThreadDetect(canvas) {
  mainDetector ??= (async () => {
    const lib = await import(TRANSFORMERS);
    return { lib, det: await lib.pipeline('object-detection', MODEL) };
  })();
  const { lib, det } = await mainDetector;
  return det(lib.RawImage.fromCanvas(canvas), { threshold: 0.5, percentage: true });
}
async function detectFrame(canvas, ctx) {
  if (backend === 'worker') {
    try {
      await withTimeout(workerReady, 180000);
      const out = await withTimeout(detectInWorker(ctx.getImageData(0, 0, canvas.width, canvas.height)), workerAnswered ? 10000 : 20000);
      workerAnswered = true;
      return out;
    } catch {
      backend = 'main';
      worker?.terminate();
      pending.clear();
      $('#model').textContent = 'Worker inference stalled in this browser: using main-thread inference.';
    }
  }
  return mainThreadDetect(canvas);
}
function detectInWorker(imageData) {
  const id = ++reqId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ type: 'detect', id, width: imageData.width, height: imageData.height, buffer: imageData.data.buffer, threshold: 0.5 }, [imageData.data.buffer]);
  });
}

// ── camera ───────────────────────────────────────────────────────────────────
class Camera {
  constructor({ name, kind, video = null }) {
    Object.assign(this, { name, kind, video });
    this.tracker = new Tracker({ iouThreshold: kind === 'sim' ? 0.25 : 0.2, maxAgeMs: kind === 'sim' ? 1500 : 2500 });
    this.state = {};
    this.t0 = performance.now();
    this.busy = false;
    this.lastDetect = 0;
    this.frames = 0; this.fpsT = performance.now(); this.fps = 0;
    this.drawing = null;
    this.zones = kind === 'sim' ? structuredClone(SIM_ZONES) : this.loadZones();
    this.el = $('#tileTpl').content.firstElementChild.cloneNode(true);
    this.canvas = this.el.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.el.querySelector('.name').textContent = name;
    this.el.querySelector('.close').onclick = () => this.destroy();
    this.el.querySelector('.clearZones').onclick = () => { this.zones = []; this.saveZones(); };
    this.el.querySelector('.zoneBtn').onclick = () => this.startZone();
    this.canvas.addEventListener('click', (e) => this.addPoint(e));
    this.canvas.addEventListener('dblclick', () => this.finishZone());
    $('#cams').appendChild(this.el);
    if (kind !== 'sim') getWorker();
  }

  loadZones() { try { return JSON.parse(localStorage.getItem(`sentinel:zones:${this.name}`)) || []; } catch { return []; } }
  saveZones() { if (this.kind !== 'sim') try { localStorage.setItem(`sentinel:zones:${this.name}`, JSON.stringify(this.zones)); } catch { /* private mode */ } }

  startZone() { this.drawing = []; this.el.querySelector('.view').classList.add('drawing'); this.el.querySelector('.hint').hidden = false; }
  addPoint(e) {
    if (!this.drawing) return;
    const r = this.canvas.getBoundingClientRect();
    this.drawing.push({ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
  }
  finishZone() {
    if (!this.drawing) return;
    const pts = this.drawing.slice(0, -1);           // dblclick also fired a click
    this.drawing = null;
    this.el.querySelector('.view').classList.remove('drawing');
    this.el.querySelector('.hint').hidden = true;
    if (pts.length < 3) return;
    const name = prompt('Zone name?', `Zone ${this.zones.length + 1}`) || `Zone ${this.zones.length + 1}`;
    const kind = confirm('OK = RESTRICTED zone (any entry alerts)\nCancel = WATCH zone (alerts on loitering)') ? 'restricted' : 'watch';
    this.zones.push({ id: `z${Date.now()}`, name, kind, polygon: pts });
    this.saveZones();
  }

  async detect(t) {
    const v = this.video;
    if (this.busy || t - this.lastDetect < (backend === 'worker' ? DETECT_EVERY_MS : DETECT_EVERY_MS * 2) || !v || v.readyState < 2) return;
    this.busy = true; this.lastDetect = t;
    try {
      const off = document.createElement('canvas');
      off.width = 480; off.height = Math.round((480 * v.videoHeight) / v.videoWidth) || 270;
      const octx = off.getContext('2d', { willReadFrequently: true });
      octx.drawImage(v, 0, 0, off.width, off.height);
      const out = await detectFrame(off, octx);
      const dets = out.filter((d) => WATCHED.has(d.label)).map((d) => ({
        label: d.label, score: d.score,
        box: { x: d.box.xmin, y: d.box.ymin, w: d.box.xmax - d.box.xmin, h: d.box.ymax - d.box.ymin },
      }));
      this.tracker.update(dets, performance.now());
    } catch (e) { console.error(e); }
    finally { this.busy = false; }
  }

  step(t) {
    let tracks;
    if (this.kind === 'sim') tracks = this.tracker.update(simulate(t - this.t0), t);
    else { this.detect(t); tracks = this.tracker.active(t, 1200); }
    const created = alerts.ingest(evaluate(tracks, this.zones, t, this.state, config), { camera: this.name, t });
    this.draw(tracks);
    if (created.length) {
      const snap = this.snapshot();
      created.forEach((a) => { a.snapshot = snap; });
      alertsVersion++;
      if ($('#sound').checked && created.some((a) => a.severity === 'critical' || a.severity === 'high')) beep();
    }
    this.el.classList.toggle('alerting', alerts.queue().some((a) => a.camera === this.name && (a.severity === 'critical' || a.severity === 'high')));
    this.frames++;
    if (t - this.fpsT > 1000) { this.fps = this.frames; this.frames = 0; this.fpsT = t; this.el.querySelector('.fps').textContent = `${this.fps} fps · ${tracks.length} tracked`; }
    return tracks.length;
  }

  draw(tracks) {
    const c = this.canvas, ctx = this.ctx;
    const r = c.getBoundingClientRect();
    if (c.width !== Math.round(r.width) || c.height !== Math.round(r.height)) { c.width = Math.round(r.width); c.height = Math.round(r.height); }
    const W = c.width, H = c.height;
    if (this.kind === 'sim') drawLobby(ctx, W, H);
    else if (this.video?.readyState >= 2) ctx.drawImage(this.video, 0, 0, W, H);
    else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }

    for (const z of this.zones) {
      ctx.beginPath();
      z.polygon.forEach((p, i) => (i ? ctx.lineTo(p.x * W, p.y * H) : ctx.moveTo(p.x * W, p.y * H)));
      ctx.closePath();
      ctx.fillStyle = z.kind === 'restricted' ? 'rgba(244,63,94,.16)' : 'rgba(250,204,21,.14)';
      ctx.strokeStyle = z.kind === 'restricted' ? '#f43f5e' : '#facc15';
      ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = ctx.strokeStyle; ctx.font = '600 11px system-ui';
      ctx.fillText(`${z.kind === 'restricted' ? '⛔' : '👁'} ${z.name}`, z.polygon[0].x * W + 4, z.polygon[0].y * H + 14);
    }

    for (const tr of tracks) {
      const x = tr.box.x * W, y = tr.box.y * H, w = tr.box.w * W, h = tr.box.h * H;
      if (this.kind === 'sim') drawActor(ctx, tr, x, y, w, h);
      else if (tr.label === PERSON && $('#privacy').checked) pixelate(ctx, this.video, tr.box, x, y, w, h);
      const color = tr.label === PERSON ? '#22d3ee' : '#fb923c';
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = color; ctx.font = '600 11px ui-monospace,monospace';
      ctx.fillText(`#${tr.id} ${tr.label}`, x + 2, Math.max(11, y - 4));
    }

    if (this.drawing?.length) {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath();
      this.drawing.forEach((p, i) => (i ? ctx.lineTo(p.x * W, p.y * H) : ctx.moveTo(p.x * W, p.y * H)));
      ctx.stroke();
      this.drawing.forEach((p) => { ctx.fillStyle = '#fff'; ctx.fillRect(p.x * W - 3, p.y * H - 3, 6, 6); });
    }
  }

  snapshot() {
    const s = document.createElement('canvas'); s.width = 192; s.height = 108;
    s.getContext('2d').drawImage(this.canvas, 0, 0, s.width, s.height);
    return s.toDataURL('image/jpeg', 0.7);
  }

  destroy() {
    this.video?.srcObject?.getTracks?.().forEach((t) => t.stop());
    this.el.remove();
    cameras.splice(cameras.indexOf(this), 1);
  }
}

// ── drawing helpers ───────────────────────────────────────────────────────────
function drawLobby(ctx, W, H) {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#1b2438'); g.addColorStop(0.38, '#20293f'); g.addColorStop(0.4, '#2c3550'); g.addColorStop(1, '#3a4463');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,.05)';
  for (let i = 1; i < 12; i++) { ctx.beginPath(); ctx.moveTo((i / 12) * W, 0.4 * H); ctx.lineTo(((i - 6) / 4 + 0.5) * W, H); ctx.stroke(); }
  ctx.fillStyle = 'rgba(255,255,255,.08)'; ctx.fillRect(0.74 * W, 0.12 * H, 0.18 * W, 0.28 * H);    // door
  ctx.fillStyle = 'rgba(255,255,255,.25)'; ctx.font = '600 11px system-ui'; ctx.fillText('SIMULATED · LOBBY CAM', 10, 18);
}

function drawActor(ctx, tr, x, y, w, h) {
  if (tr.label !== PERSON) { ctx.fillStyle = '#c2410c'; ctx.fillRect(x, y, w, h); ctx.fillStyle = '#7c2d12'; ctx.fillRect(x + w * 0.35, y - h * 0.15, w * 0.3, h * 0.15); return; }
  ctx.fillStyle = '#94a3b8';
  if (h > w) {   // upright
    const r = Math.min(w, h * 0.16) * 0.5;
    ctx.beginPath(); ctx.arc(x + w / 2, y + r, r, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.roundRect?.(x + w * 0.15, y + 2 * r + 2, w * 0.7, h - 2 * r - 2, 6); ctx.fill();
  } else {       // lying down
    const r = h * 0.45;
    ctx.beginPath(); ctx.arc(x + r, y + h / 2, r, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.roundRect?.(x + 2 * r + 2, y + h * 0.15, w - 2 * r - 2, h * 0.7, 6); ctx.fill();
  }
}

function pixelate(ctx, video, box, x, y, w, h) {
  if (!video || w < 2 || h < 2) return;
  const vx = box.x * video.videoWidth, vy = box.y * video.videoHeight, vw = box.w * video.videoWidth, vh = box.h * video.videoHeight;
  const tmp = pixelate.c ??= document.createElement('canvas');
  tmp.width = Math.max(1, Math.round(w / 12)); tmp.height = Math.max(1, Math.round(h / 12));
  tmp.getContext('2d').drawImage(video, vx, vy, vw, vh, 0, 0, tmp.width, tmp.height);
  ctx.imageSmoothingEnabled = false; ctx.drawImage(tmp, x, y, w, h); ctx.imageSmoothingEnabled = true;
}

let audioCtx;
function beep() {
  try {
    audioCtx ??= new AudioContext();
    const o = audioCtx.createOscillator(), gn = audioCtx.createGain();
    o.frequency.value = 880; gn.gain.value = 0.06; o.connect(gn).connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.18);
  } catch { /* audio blocked until user gesture */ }
}

// ── side panels ──────────────────────────────────────────────────────────────
const ago = (t) => { const s = Math.round((performance.now() - t) / 1000); return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`; };
let renderedVersion = -1;
function renderPanels(trackCount) {
  const st = alerts.stats();
  $('#stats').innerHTML = `<span><b>${cameras.length}</b> cameras</span><span><b>${trackCount}</b> tracked</span><span><b>${st.open}</b> open</span><span><b>${st.total}</b> total alerts</span>`;
  $('#openCount').textContent = st.open;
  if (renderedVersion === alertsVersion) { document.querySelectorAll('.alert .meta time').forEach((el) => { el.textContent = ago(+el.dataset.t); }); return; }
  renderedVersion = alertsVersion;
  const q = alerts.queue();
  $('#queue').innerHTML = q.length ? q.map((a) => `
    <div class="alert ${a.severity}">
      <img src="${a.snapshot || ''}" alt="">
      <div><div class="msg">${esc(a.message)}</div>
        <div class="meta">${esc(a.camera)} · ${a.rule} · ${a.severity} · <time data-t="${a.createdAt}">${ago(a.createdAt)}</time>${a.count > 1 ? ` · ×${a.count}` : ''}</div>
        <div class="acts"><button data-id="${a.id}" data-act="acknowledge">Ack</button><button data-id="${a.id}" data-act="dismiss">Dismiss</button><button data-id="${a.id}" data-act="escalate">Escalate</button></div>
      </div></div>`).join('') : '<p class="muted">No open alerts.</p>';
  $('#log').innerHTML = alerts.log.slice(0, 40).map((l) => `<li>${new Date(performance.timeOrigin + l.t).toLocaleTimeString()} ${l.action} #${l.alertId} ${l.rule} @ ${esc(l.camera)}</li>`).join('');
}
$('#queue').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  alerts.act(+b.dataset.id, b.dataset.act, performance.now());
  alertsVersion++;
});
$('#export').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([alerts.exportJSON()], { type: 'application/json' }));
  a.download = `sentinel-incidents-${new Date().toISOString().slice(0, 19)}.json`;
  a.click();
});
for (const [id, key, out] of [['loiterSeconds', 'loiterSeconds', 'vLoiter'], ['crowdSize', 'crowdSize', 'vCrowd'], ['unattendedSeconds', 'unattendedSeconds', 'vBag']]) {
  $(`#${id}`).addEventListener('input', (e) => { config[key] = +e.target.value; $(`#${out}`).textContent = e.target.value; });
}

// ── sources ──────────────────────────────────────────────────────────────────
let simCount = 0;
$('#addSim').onclick = () => cameras.push(new Camera({ name: `Lobby sim ${++simCount}`, kind: 'sim' }));
$('#addCam').onclick = async () => {
  try {
    const v = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
    v.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } });
    await v.play();
    cameras.push(new Camera({ name: `Webcam ${cameras.filter((c) => c.kind === 'webcam').length + 1}`, kind: 'webcam', video: v }));
  } catch (e) { alert('Webcam unavailable: ' + e.message); }
};
$('#addFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  const v = Object.assign(document.createElement('video'), { muted: true, loop: true, playsInline: true, src: URL.createObjectURL(f) });
  await v.play();
  cameras.push(new Camera({ name: f.name.slice(0, 28), kind: 'file', video: v }));
  e.target.value = '';
};

// ── main loop ────────────────────────────────────────────────────────────────
let lastPanel = 0;
function loop(t) {
  let tracked = 0;
  for (const cam of cameras) tracked += cam.step(t);
  if (t - lastPanel > 400) { renderPanels(tracked); lastPanel = t; }
  requestAnimationFrame(loop);
}
cameras.push(new Camera({ name: 'Lobby sim 1', kind: 'sim' }));
simCount = 1;
requestAnimationFrame(loop);
