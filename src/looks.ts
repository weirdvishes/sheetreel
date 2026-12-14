// Print treatments for frames that go onto paper, plus playback adjustments.

export type PrintLook = 'color' | 'mono' | 'faded' | 'lines' | 'poster' | 'blank';

export const PRINT_LOOKS: { id: PrintLook; label: string; hint: string }[] = [
  { id: 'color', label: 'Colour', hint: 'The frame as it is' },
  { id: 'mono', label: 'Mono', hint: 'Greyscale, saves ink' },
  { id: 'faded', label: 'Faded', hint: 'Light print to paint over' },
  { id: 'lines', label: 'Trace lines', hint: 'Edges only, for drawing' },
  { id: 'poster', label: 'Poster', hint: 'Three flat tones' },
  { id: 'blank', label: 'Blank', hint: 'Empty frames, draw from scratch' },
];

export type Onion = 'off' | 'prev' | 'both';

export const ONION_MODES: { id: Onion; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'prev', label: 'Previous' },
  { id: 'both', label: 'Both sides' },
];

export interface PrintOptions {
  look: PrintLook;
  fade: number; // 0..0.9 extra lightening
  onion?: Onion;
}

type Src = CanvasImageSource & { width: number; height: number };

/** Ghost neighbours, as in traditional animation paper. Non-photo blue for the previous frame, a warm red for the next. */
const ONION_PREV = [96, 170, 214];
const ONION_NEXT = [226, 120, 110];

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export function applyPrintLook(src: Src, opts: PrintOptions, maxW = 1100, neighbours: { prev?: Src | null; next?: Src | null } = {}): OffscreenCanvas {
  const scale = Math.min(1, maxW / src.width);
  const w = Math.round(src.width * scale), h = Math.round(src.height * scale);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  if (opts.look === 'blank') {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
  } else ctx.drawImage(src, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = w * h;
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) lum[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];

  if (opts.look === 'blank') {
    // nothing: white paper
  } else if (opts.look === 'mono' || opts.look === 'faded') {
    const mono = opts.look === 'mono';
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        let v = mono ? lum[i] : d[i * 4 + k];
        if (!mono) v = 255 - (255 - v) * 0.4; // faded: 40% ink
        d[i * 4 + k] = v;
      }
    }
  } else if (opts.look === 'poster') {
    for (let i = 0; i < n; i++) {
      const v = lum[i] < 85 ? 40 : lum[i] < 170 ? 150 : 255;
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v;
    }
  } else if (opts.look === 'lines') {
    const e = edgeMap(lum, w, h);
    for (let i = 0; i < n; i++) {
      const v = 255 - 255 * Math.pow(e[i], 0.8) * 0.9;
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v;
    }
  }
  if (opts.fade > 0) {
    const f = Math.min(0.9, opts.fade);
    for (let i = 0; i < n * 4; i++) if ((i & 3) !== 3) d[i] = 255 - (255 - d[i]) * (1 - f);
  }
  if (opts.onion && opts.onion !== 'off') {
    const layers: [Src | null | undefined, number[]][] = [[neighbours.prev, ONION_PREV]];
    if (opts.onion === 'both') layers.push([neighbours.next, ONION_NEXT]);
    for (const [ghost, col] of layers) {
      if (!ghost) continue;
      const e = edgeMap(luminance(ghost, w, h), w, h);
      for (let i = 0; i < n; i++) {
        const a = Math.min(1, e[i] * 1.1) * 0.75;
        if (a < 0.02) continue;
        // multiply the ink colour in, like a light pencil line under the print
        for (let k = 0; k < 3; k++) d[i * 4 + k] *= 1 - a * (1 - col[k] / 255);
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function luminance(src: Src, w: number, h: number): Float32Array {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(src, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
  return out;
}

/** Sobel edge strength, normalised to 0..1 against a high percentile. */
export function edgeMap(lum: Float32Array, w: number, h: number): Float32Array {
  const n = w * h;
  const b = blur(lum, w, h);
  let max = 1;
  const mag = new Float32Array(n);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -b[i - w - 1] - 2 * b[i - 1] - b[i + w - 1] + b[i - w + 1] + 2 * b[i + 1] + b[i + w + 1];
      const gy = -b[i - w - 1] - 2 * b[i - w] - b[i - w + 1] + b[i + w - 1] + 2 * b[i + w] + b[i + w + 1];
      mag[i] = Math.hypot(gx, gy);
      if (mag[i] > max) max = mag[i];
    }
  // Normalise against a high percentile so a few strong edges don't wash out the rest
  const sorted = Float32Array.from(mag).sort();
  const ref = Math.max(sorted[Math.floor(n * 0.97)], max * 0.15, 1);
  for (let i = 0; i < n; i++) mag[i] = Math.min(1, mag[i] / ref);
  return mag;
}

function blur(src: Float32Array, w: number, h: number) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      tmp[i] = (src[i - (x > 0 ? 1 : 0)] + 2 * src[i] + src[i + (x < w - 1 ? 1 : 0)]) / 4;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      out[i] = (tmp[i - (y > 0 ? w : 0)] + 2 * tmp[i] + tmp[i + (y < h - 1 ? w : 0)]) / 4;
    }
  return out;
}

// ---- Playback adjustments ----

export interface Adjust {
  brightness: number; // -1..1
  contrast: number; // -1..1
  saturation: number; // -1..1
  grain: number; // 0..1
}

export const NO_ADJUST: Adjust = { brightness: 0, contrast: 0, saturation: 0, grain: 0 };

export function isNeutral(a: Adjust) {
  return !a.brightness && !a.contrast && !a.saturation && !a.grain;
}

export function adjustPixels(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, w: number, h: number, a: Adjust, seed: number) {
  if (isNeutral(a)) return;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const br = a.brightness * 255 * 0.5;
  const ct = Math.pow(1 + a.contrast, 2);
  const sat = 1 + a.saturation;
  const grain = a.grain * 60;
  let r = seed * 9301 + 49297;
  for (let i = 0; i < d.length; i += 4) {
    let R = d[i], G = d[i + 1], B = d[i + 2];
    const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    R = L + (R - L) * sat; G = L + (G - L) * sat; B = L + (B - L) * sat;
    R = (R - 128) * ct + 128 + br; G = (G - 128) * ct + 128 + br; B = (B - 128) * ct + 128 + br;
    if (grain) {
      r = (r * 1103515245 + 12345) & 0x7fffffff;
      const g = ((r / 0x7fffffff) - 0.5) * grain;
      R += g; G += g; B += g;
    }
    d[i] = R; d[i + 1] = G; d[i + 2] = B;
  }
  ctx.putImageData(img, 0, 0);
}

export function canvasOf(w: number, h: number): AnyCanvas {
  return typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : new OffscreenCanvas(w, h);
}
