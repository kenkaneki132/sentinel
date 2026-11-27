// Lightweight multi-object tracker (SORT-style greedy IoU matching, no Kalman filter).
// Gives detections stable IDs across frames so rules can reason about duration and motion.

export function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
export const footPoint = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h });   // where a person touches the ground

export class Tracker {
  /**
   * @param {object} opts
   * @param {number} opts.iouThreshold minimum IoU to continue a track
   * @param {number} opts.maxAgeMs drop tracks not seen for this long
   * @param {number} opts.historySize number of past boxes kept per track
   */
  constructor({ iouThreshold = 0.25, maxAgeMs = 1500, historySize = 60 } = {}) {
    Object.assign(this, { iouThreshold, maxAgeMs, historySize });
    this.tracks = new Map();
    this.nextId = 1;
  }

  /**
   * @param {{label:string, score:number, box:{x,y,w,h}}[]} detections boxes in normalized [0,1] coords
   * @param {number} t timestamp in ms
   * @returns active tracks after the update
   */
  update(detections, t) {
    const candidates = [];
    for (const [id, tr] of this.tracks) {
      detections.forEach((d, j) => {
        if (d.label !== tr.label) return;
        const s = iou(tr.box, d.box);
        if (s >= this.iouThreshold) candidates.push({ id, j, s });
      });
    }
    candidates.sort((a, b) => b.s - a.s);
    const usedTracks = new Set(), usedDets = new Set();
    for (const c of candidates) {
      if (usedTracks.has(c.id) || usedDets.has(c.j)) continue;
      usedTracks.add(c.id); usedDets.add(c.j);
      const tr = this.tracks.get(c.id), d = detections[c.j];
      tr.box = d.box; tr.score = d.score; tr.lastSeen = t; tr.hits++;
      tr.history.push({ t, box: d.box });
      if (tr.history.length > this.historySize) tr.history.shift();
    }
    detections.forEach((d, j) => {
      if (usedDets.has(j)) return;
      const id = this.nextId++;
      this.tracks.set(id, { id, label: d.label, box: d.box, score: d.score, firstSeen: t, lastSeen: t, hits: 1, history: [{ t, box: d.box }] });
    });
    for (const [id, tr] of this.tracks) if (t - tr.lastSeen > this.maxAgeMs) this.tracks.delete(id);
    return this.active(t);
  }

  /** Tracks seen in the current frame (or very recently). */
  active(t, graceMs = 300) {
    return [...this.tracks.values()].filter((tr) => t - tr.lastSeen <= graceMs);
  }

  reset() { this.tracks.clear(); this.nextId = 1; }
}

/** Pixels-per-second-ish speed of a track's center over its recent history (normalized units / s). */
export function speed(track, windowMs = 1000) {
  const h = track.history;
  if (h.length < 2) return 0;
  const last = h[h.length - 1];
  let first = h[0];
  for (const p of h) if (last.t - p.t <= windowMs) { first = p; break; }
  const dt = (last.t - first.t) / 1000;
  if (dt <= 0) return 0;
  const a = center(first.box), b = center(last.box);
  return Math.hypot(b.x - a.x, b.y - a.y) / dt;
}
