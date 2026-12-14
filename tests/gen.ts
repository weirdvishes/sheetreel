// Test fixtures that run in the browser: a synthetic clip, PDF rasterising, and a scan/photo simulator.
import { Input, ALL_FORMATS, BlobSource, Output, Mp4OutputFormat, BufferTarget, CanvasSource, AudioBufferSource, QUALITY_HIGH } from 'mediabunny';
import { fitHomography } from '../src/homography';
import { computeLayout, type LayoutParams } from '../src/layout';

export async function makeVideo(seconds = 2.5, fps = 24, w = 640, h = 360): Promise<Blob> {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const vs = new CanvasSource(canvas, { codec: 'avc', bitrate: QUALITY_HIGH });
  output.addVideoTrack(vs, { frameRate: fps });
  const as = new AudioBufferSource({ codec: 'aac', bitrate: 128000 });
  output.addAudioTrack(as);
  await output.start();
  const n = Math.round(seconds * fps);
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, `hsl(${(t * 140) % 360} 70% 70%)`);
    g.addColorStop(1, `hsl(${(t * 140 + 120) % 360} 60% 35%)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#111';
    ctx.beginPath();
    ctx.arc(60 + (w - 120) * (t / seconds), h / 2 + Math.sin(t * 6) * h * 0.3, 42, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 90px sans-serif';
    ctx.fillText(String(i), 24 + (i % 4) * 30, 100 + (i % 3) * 90);
    await vs.add(t, 1 / fps);
  }
  const sr = 48000;
  const ab = new AudioBuffer({ length: Math.round(seconds * sr), numberOfChannels: 2, sampleRate: sr });
  for (let ch = 0; ch < 2; ch++) {
    const d = ab.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }
  await as.add(ab);
  await output.finalize();
  return new Blob([output.target.buffer!], { type: 'video/mp4' });
}

export async function pdfToCanvases(bytes: Uint8Array, dpi: number): Promise<HTMLCanvasElement[]> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  const out: HTMLCanvasElement[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: dpi / 72 });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await page.render({ canvas: c, canvasContext: c.getContext('2d')!, viewport: vp } as any).promise;
    out.push(c);
  }
  return out;
}

function rng(seed: number) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
}

/** Paint random strokes inside the frames (not on the markers). */
export function paintOver(page: HTMLCanvasElement, layout: LayoutParams, seed: number) {
  const L = computeLayout(layout);
  const s = page.width / L.pageW;
  const ctx = page.getContext('2d')!;
  const r = rng(seed);
  for (const cell of L.cells) {
    for (let k = 0; k < 3; k++) {
      ctx.strokeStyle = `hsla(${r() * 360} 80% 45% / 0.55)`;
      ctx.lineWidth = (1 + r() * 2.5) * s;
      ctx.lineCap = 'round';
      ctx.beginPath();
      const x0 = cell.x + 2, y0 = cell.y + 2, w = cell.w - 4, h = cell.h - 4;
      ctx.moveTo((x0 + r() * w) * s, (y0 + r() * h) * s);
      ctx.quadraticCurveTo((x0 + r() * w) * s, (y0 + r() * h) * s, (x0 + r() * w) * s, (y0 + r() * h) * s);
      ctx.stroke();
    }
  }
}

export interface PhotoOpts { outW: number; outH: number; quad: [number, number][]; bend: number; light: number; noise: number; blur: number; seed: number }

/** Simulate a phone photo: the page warped onto a quad on a dark desk, bent, unevenly lit, noisy, slightly soft. */
export async function simulatePhoto(page: HTMLCanvasElement, o: PhotoOpts): Promise<Blob> {
  const pw = page.width, ph = page.height;
  const src = page.getContext('2d')!.getImageData(0, 0, pw, ph).data;
  const H = fitHomography(o.quad.map(([x, y]) => ({ x, y })), [{ x: 0, y: 0 }, { x: pw, y: 0 }, { x: pw, y: ph }, { x: 0, y: ph }])!;
  const out = new ImageData(o.outW, o.outH);
  const d = out.data;
  const r = rng(o.seed);
  for (let y = 0; y < o.outH; y++)
    for (let x = 0; x < o.outW; x++) {
      const w = H[6] * x + H[7] * y + H[8];
      let u = (H[0] * x + H[1] * y + H[2]) / w;
      let v = (H[3] * x + H[4] * y + H[5]) / w;
      // paper bend: a gentle wave across the page
      v += Math.sin((u / pw) * Math.PI) * o.bend;
      u += Math.sin((v / ph) * Math.PI * 2) * o.bend * 0.4;
      const i = (y * o.outW + x) * 4;
      const shade = 1 - o.light * (x / o.outW) * 0.8 - o.light * (y / o.outH) * 0.3;
      const tint = [1.0, 0.96, 0.86]; // warm indoor light
      if (u >= 0 && v >= 0 && u < pw - 1 && v < ph - 1) {
        const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0;
        const a = (y0 * pw + x0) * 4, b = a + 4, c = a + pw * 4, e = c + 4;
        for (let ch = 0; ch < 3; ch++) {
          const val = (src[a + ch] * (1 - fx) + src[b + ch] * fx) * (1 - fy) + (src[c + ch] * (1 - fx) + src[e + ch] * fx) * fy;
          d[i + ch] = val * shade * tint[ch] + (r() - 0.5) * o.noise;
        }
      } else {
        const wood = 40 + 12 * Math.sin(x * 0.02 + Math.sin(y * 0.005) * 3);
        d[i] = wood * 1.3 * shade; d[i + 1] = wood * 0.9 * shade; d[i + 2] = wood * 0.6 * shade;
      }
      d[i + 3] = 255;
    }
  const c1 = new OffscreenCanvas(o.outW, o.outH);
  c1.getContext('2d')!.putImageData(out, 0, 0);
  const c2 = new OffscreenCanvas(o.outW, o.outH);
  const ctx2 = c2.getContext('2d')!;
  ctx2.filter = `blur(${o.blur}px)`;
  ctx2.drawImage(c1, 0, 0);
  return c2.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

/** Pearson correlation between two images at a small size, greyscale. */
export function similarity(a: CanvasImageSource, b: CanvasImageSource, w = 48, h = 27): number {
  const g = (img: CanvasImageSource) => {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const out = new Float64Array(w * h);
    for (let i = 0; i < w * h; i++) out[i] = 0.3 * d[i * 4] + 0.59 * d[i * 4 + 1] + 0.11 * d[i * 4 + 2];
    return out;
  };
  const x = g(a), y = g(b);
  const mx = x.reduce((s, v) => s + v, 0) / x.length, my = y.reduce((s, v) => s + v, 0) / y.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < x.length; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
  return sxy / Math.sqrt(sxx * syy || 1);
}

export async function probe(b: Blob) {
  const input = new Input({ source: new BlobSource(b), formats: ALL_FORMATS });
  const v = await input.getPrimaryVideoTrack();
  const a = await input.getPrimaryAudioTrack();
  return { size: b.size, dur: +(await input.computeDuration()).toFixed(3), w: v?.displayWidth, h: v?.displayHeight, codec: v?.codec, audio: a?.codec ?? null };
}

/** RGBA canvas -> I420 bytes (for a Y4M fake camera stream). */
export async function toI420(blob: Blob, w: number, h: number): Promise<string> {
  const bmp = await createImageBitmap(blob);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(w * h * 1.5);
  const Y = out.subarray(0, w * h), U = out.subarray(w * h, w * h * 1.25), V = out.subarray(w * h * 1.25);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      Y[y * w + x] = Math.max(0, Math.min(255, 0.257 * r + 0.504 * g + 0.098 * b + 16));
      if (!(x & 1) && !(y & 1)) {
        const k = (y >> 1) * (w >> 1) + (x >> 1);
        U[k] = Math.max(0, Math.min(255, -0.148 * r - 0.291 * g + 0.439 * b + 128));
        V[k] = Math.max(0, Math.min(255, 0.439 * r - 0.368 * g - 0.071 * b + 128));
      }
    }
  let s = '';
  for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return btoa(s);
}

export function hasBlueInk(c: HTMLCanvasElement): number {
  const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 2] > d[i] + 40 && d[i + 2] > d[i + 1] + 10 && d[i] < 200) n++;
  return n;
}
