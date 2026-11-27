// Incident rules evaluated on tracker output. Pure: (tracks, zones, time, state) → events.
import { footPoint, center, speed } from './tracker.js';

/** Ray-casting point-in-polygon; polygon = [{x,y}, ...] in normalized coords. */
export function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export const PERSON = 'person';
export const BAGS = new Set(['backpack', 'handbag', 'suitcase']);

export const DEFAULT_CONFIG = {
  loiterSeconds: 8,          // person inside a watched zone longer than this
  fallSeconds: 1.0,          // posture must stay horizontal this long
  crowdSize: 5,              // persons in frame
  unattendedSeconds: 10,     // bag stationary with no person nearby
  unattendedRadius: 0.15,    // normalized distance counted as "nearby"
  stationarySpeed: 0.02,     // normalized units / s
};

/** Aspect ratio h/w: standing people are tall (>1.3), fallen people are wide (<0.9). */
const aspect = (b) => b.h / Math.max(b.w, 1e-6);

/**
 * Evaluates all rules.
 * @param tracks active tracks from Tracker
 * @param zones [{id, name, kind: 'restricted'|'watch', polygon}]
 * @param t current time (ms)
 * @param state mutable per-camera memory (create with {}), e.g. zone entry times
 * @returns [{rule, severity, trackId, zoneId?, message}]
 */
export function evaluate(tracks, zones, t, state, config = DEFAULT_CONFIG) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  state.zoneEntry ??= new Map();     // `${trackId}:${zoneId}` → entry time
  state.horizontalSince ??= new Map();
  state.stillSince ??= new Map();
  const events = [];
  const people = tracks.filter((tr) => tr.label === PERSON);

  for (const tr of people) {
    const foot = footPoint(tr.box);
    for (const z of zones) {
      const key = `${tr.id}:${z.id}`;
      if (pointInPolygon(foot, z.polygon)) {
        if (!state.zoneEntry.has(key)) state.zoneEntry.set(key, t);
        const dwell = (t - state.zoneEntry.get(key)) / 1000;
        if (z.kind === 'restricted') events.push({ rule: 'intrusion', severity: 'high', trackId: tr.id, zoneId: z.id, message: `Person #${tr.id} entered restricted zone "${z.name}"` });
        if (z.kind === 'watch' && dwell >= cfg.loiterSeconds) events.push({ rule: 'loitering', severity: 'medium', trackId: tr.id, zoneId: z.id, message: `Person #${tr.id} loitering in "${z.name}" for ${Math.floor(dwell)}s` });
      } else {
        state.zoneEntry.delete(key);
      }
    }

    // Fall: was upright earlier in its history, and has been horizontal for fallSeconds.
    const wasUpright = tr.history.some((h) => aspect(h.box) > 1.3);
    if (aspect(tr.box) < 0.9 && wasUpright) {
      if (!state.horizontalSince.has(tr.id)) state.horizontalSince.set(tr.id, t);
      if ((t - state.horizontalSince.get(tr.id)) / 1000 >= cfg.fallSeconds) {
        events.push({ rule: 'fall', severity: 'critical', trackId: tr.id, message: `Possible fall: person #${tr.id} is down` });
      }
    } else {
      state.horizontalSince.delete(tr.id);
    }
  }

  if (people.length >= cfg.crowdSize) {
    events.push({ rule: 'crowding', severity: 'low', trackId: null, message: `Crowding: ${people.length} people in view` });
  }

  for (const bag of tracks.filter((tr) => BAGS.has(tr.label))) {
    const still = speed(bag) < cfg.stationarySpeed;
    const c = center(bag.box);
    const attended = people.some((p) => { const q = center(p.box); return Math.hypot(q.x - c.x, q.y - c.y) < cfg.unattendedRadius; });
    if (still && !attended) {
      if (!state.stillSince.has(bag.id)) state.stillSince.set(bag.id, t);
      const s = (t - state.stillSince.get(bag.id)) / 1000;
      if (s >= cfg.unattendedSeconds) events.push({ rule: 'unattended', severity: 'high', trackId: bag.id, message: `Unattended ${bag.label} (#${bag.id}) for ${Math.floor(s)}s` });
    } else {
      state.stillSince.delete(bag.id);
    }
  }
  return events;
}
