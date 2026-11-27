// Runs object detection off the main thread so video, overlays and the alert UI stay smooth.
// Messages in:  { type: 'detect', id, width, height, buffer }   (RGBA pixels, transferred)
// Messages out: { type: 'progress', loaded, total } | { type: 'ready' } | { type: 'result', id, detections } | { type: 'error', id, message }
const TRANSFORMERS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const MODEL = 'Xenova/yolos-tiny';

let lib, detector;
const files = new Map();

async function load() {
  if (detector) return detector;
  lib = await import(TRANSFORMERS);
  detector = await lib.pipeline('object-detection', MODEL, {
    progress_callback: (p) => {
      if (p.status !== 'progress' || !p.total) return;
      files.set(p.file, p);
      const loaded = [...files.values()].reduce((a, f) => a + f.loaded, 0);
      const total = [...files.values()].reduce((a, f) => a + f.total, 0);
      self.postMessage({ type: 'progress', loaded, total });
    },
  });
  self.postMessage({ type: 'ready' });
  return detector;
}

self.onmessage = async ({ data }) => {
  if (data.type === 'load') { try { await load(); } catch (e) { self.postMessage({ type: 'error', message: e.message }); } return; }
  if (data.type !== 'detect') return;
  try {
    const det = await load();
    const image = new lib.RawImage(new Uint8ClampedArray(data.buffer), data.width, data.height, 4);
    const out = await det(image, { threshold: data.threshold ?? 0.5, percentage: true });
    self.postMessage({ type: 'result', id: data.id, detections: out });
  } catch (e) {
    self.postMessage({ type: 'error', id: data.id, message: e.message });
  }
};
