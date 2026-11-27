// Deterministic synthetic "camera": scripted people and objects that exercise every rule.
// Lets anyone try Sentinel without footage or a webcam, and makes the rules engine testable end-to-end.

const lerp = (a, b, k) => a + (b - a) * Math.max(0, Math.min(1, k));
const person = (cx, footY, h = 0.28) => ({ x: cx - h * 0.18, y: footY - h, w: h * 0.36, h });
const lying = (cx, footY, len = 0.26) => ({ x: cx - len / 2, y: footY - len * 0.32, w: len, h: len * 0.32 });
const falling = (cx, footY, k) => {
  const a = person(cx, footY), b = lying(cx, footY);
  return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), w: lerp(a.w, b.w, k), h: lerp(a.h, b.h, k) };
};

// Each actor: label + box(tSeconds) (or null when off-screen). The 60s scenario loops.
const ACTORS = [
  // walks left→right across the lobby
  { id: 'walker', label: 'person', box: (s) => (s < 14 ? person(lerp(0.05, 0.95, s / 14), 0.78) : null) },
  // walks into the restricted area (right side) at ~10s and stays a few seconds
  { id: 'intruder', label: 'person', box: (s) => (s >= 6 && s < 22 ? person(s < 12 ? lerp(0.3, 0.8, (s - 6) / 6) : 0.8, 0.62, 0.24) : null) },
  // loiters in the watched entrance zone from 15s to 32s
  { id: 'loiterer', label: 'person', box: (s) => (s >= 15 && s < 32 ? person(0.2 + 0.01 * Math.sin(s), 0.9, 0.3) : null) },
  // walks, then falls at ~28s and stays down
  // (the fall itself is animated over 0.8s, like a real one, so the tracker keeps the same ID)
  { id: 'faller', label: 'person', box: (s) => (s >= 22 && s < 40 ? (s < 28 ? person(lerp(0.9, 0.55, (s - 22) / 6), 0.85) : falling(0.55, 0.85, (s - 28) / 0.8)) : null) },
  // carries a bag in, drops it at ~36s and walks away
  { id: 'traveler', label: 'person', box: (s) => (s >= 32 && s < 44 ? person(s < 36 ? lerp(0.05, 0.42, (s - 32) / 4) : lerp(0.42, 0.02, (s - 36) / 6), 0.8) : null) },
  { id: 'bag', label: 'suitcase', box: (s) => (s >= 32 && s < 58 ? (s < 36 ? { x: lerp(0.05, 0.42, (s - 32) / 4) + 0.03, y: 0.72, w: 0.06, h: 0.08 } : { x: 0.45, y: 0.72, w: 0.06, h: 0.08 }) : null) },
  // a crowd gathers 46–56s
  // (kept away from the abandoned suitcase so the bag stays "unattended")
  ...[0, 1, 2, 3, 4].map((k) => ({ id: `crowd${k}`, label: 'person', box: (s) => (s >= 46 + k * 0.5 && s < 56 ? person(0.1 + k * 0.1, 0.5 + (k % 2) * 0.08, 0.22) : null) })),
];

export const SCENARIO_SECONDS = 60;

/** Detections at time t (ms), in the same shape the model produces after normalization. */
export function simulate(tMs) {
  const s = (tMs / 1000) % SCENARIO_SECONDS;
  return ACTORS.map((a) => ({ a, box: a.box(s) })).filter((x) => x.box).map(({ a, box }) => ({ label: a.label, score: 0.95, box, actor: a.id }));
}

export const SIM_ZONES = [
  { id: 'z1', name: 'Server room door', kind: 'restricted', polygon: [{ x: 0.68, y: 0.4 }, { x: 0.98, y: 0.4 }, { x: 0.98, y: 0.7 }, { x: 0.68, y: 0.7 }] },
  { id: 'z2', name: 'Entrance', kind: 'watch', polygon: [{ x: 0.02, y: 0.82 }, { x: 0.38, y: 0.82 }, { x: 0.38, y: 0.99 }, { x: 0.02, y: 0.99 }] },
];
