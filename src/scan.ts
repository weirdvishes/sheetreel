// Scan or photo of a painted sheet -> straightened, cropped, white-balanced frames.
import jsQR from 'jsqr';
import { computeLayout, decodeSheetInfo, SHEET_MARKER_BASE, MARKER_MM, HEADER_MM, type Pt, type SheetInfo, type SheetLayout } from './layout';
import { detectMarkers, resizeImageData, type Detected } from './markers';
import { apply, fitHomography, robustHomography, dist, type H } from './homography';

export interface ScanOptions {
  whiteBalance: boolean;
  maxFrameWidth: number; // cap on the stored frame width in px
}

export interface ScanResult {
  ok: boolean;
  error?: string;
  info?: SheetInfo;
  frames: { index: number; bitmap: ImageBitmap }[]; // index = 0-based frame number in the project
  markersFound: number;
  markersExpected: number;
  rmsPx?: number;
  overlay?: ImageBitmap; // small preview with detections drawn on it
  qrRead: boolean;
  /** What the scan reveal animation needs, all in the coordinates of `photo`. */
  reveal?: ScanReveal;
}

export interface ScanReveal {
  photo: ImageBitmap; // the clean photo, downscaled (same scale as overlay)
  markers: Pt[][]; // corners of every marker that was used, nearest the top-left first
  page: Pt[]; // the sheet's corners in the photo: top-left, top-right, bottom-right, bottom-left
  pageMm: { w: number; h: number };
  cellsMm: { x: number; y: number; w: number; h: number }[]; // cells in page millimetres, in frame order
}

const MAX_SCAN_SIDE = 5000;

export async function loadImageData(src: ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas): Promise<ImageData> {
  const w0 = (src as any).naturalWidth || src.width, h0 = (src as any).naturalHeight || src.height;
  const s = Math.min(1, MAX_SCAN_SIDE / Math.max(w0, h0));
  const w = Math.round(w0 * s), h = Math.round(h0 * s);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(src as CanvasImageSource, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

/**
 * The QR always sits at the same offset to the right of the sheet-number
 * marker, so straighten and enlarge just that patch before decoding. Much more
 * reliable on phone photos where the QR is small and soft.
 */
function readQrNearSheetMarker(img: ImageData, m: Detected): SheetInfo | null {
  const s = MARKER_MM / 2;
  const H = fitHomography(
    [{ x: -s, y: -s }, { x: s, y: -s }, { x: s, y: s }, { x: -s, y: s }],
    m.corners,
  );
  if (!H) return null;
  const qrSize = HEADER_MM - 4;
  const left = s + 5 - 2 + 0.5, top = -qrSize / 2 - 2; // QR starts 8.5 mm right of the marker centre; 2 mm quiet zone
  const spanW = qrSize + 4, spanH = qrSize + 4;
  for (const pxPerMm of [14, 20]) {
    const w = Math.round(spanW * pxPerMm), h = Math.round(spanH * pxPerMm);
    const out = new Uint8ClampedArray(w * h * 4);
    const d = img.data, iw = img.width, ih = img.height;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const q = apply(H, { x: left + (x + 0.5) / pxPerMm, y: top + (y + 0.5) / pxPerMm });
        const sx = Math.round(q.x), sy = Math.round(q.y);
        const o = (y * w + x) * 4;
        if (sx < 0 || sy < 0 || sx >= iw || sy >= ih) { out[o] = out[o + 1] = out[o + 2] = 255; out[o + 3] = 255; continue; }
        const i = (sy * iw + sx) * 4;
        out[o] = d[i]; out[o + 1] = d[i + 1]; out[o + 2] = d[i + 2]; out[o + 3] = 255;
      }
    const res = jsQR(out, w, h, { inversionAttempts: 'dontInvert' });
    const info = res ? decodeSheetInfo(res.data) : null;
    if (info) return info;
  }
  return null;
}

function readQr(img: ImageData): SheetInfo | null {
  for (const side of [1600, 2400, 3400]) {
    const s = Math.min(1, side / Math.max(img.width, img.height));
    const small = s < 1 ? resizeImageData(img, Math.round(img.width * s), Math.round(img.height * s)) : img;
    const res = jsQR(small.data, small.width, small.height, { inversionAttempts: 'dontInvert' });
    const info = res ? decodeSheetInfo(res.data) : null;
    if (info) return info;
    if (s === 1) break;
  }
  return null;
}

/** Page-mm corners of a marker, in the marker's own TL, TR, BR, BL order. */
function markerCornersMm(center: Pt, size: number): Pt[] {
  const h = size / 2;
  return [
    { x: center.x - h, y: center.y - h }, { x: center.x + h, y: center.y - h },
    { x: center.x + h, y: center.y + h }, { x: center.x - h, y: center.y + h },
  ];
}

/**
 * @param fallback layout to use when the QR code can't be read (e.g. the
 *   current project). The sheet number then comes from the sheet marker.
 */
export async function processScan(img: ImageData, opts: ScanOptions, fallback?: Omit<SheetInfo, 'sheet'>): Promise<ScanResult> {
  const detected = detectMarkers(img);
  const sm = detected.find((d) => d.id >= SHEET_MARKER_BASE);
  let info = (sm && readQrNearSheetMarker(img, sm)) || readQr(img);
  const qrRead = !!info;
  if (!info && fallback && sm) info = { ...fallback, sheet: sm.id - SHEET_MARKER_BASE };
  const base: ScanResult = { ok: false, frames: [], markersFound: detected.length, markersExpected: 0, qrRead };
  if (!detected.length) return { ...base, error: 'No registration markers found. Is the whole sheet in the picture and in focus?' };
  if (!info) return { ...base, error: 'Could not read this sheet’s QR code. Load the original clip first, or rescan with the QR sharper.' };

  const L = computeLayout(info);
  const posMarkers = new Map(L.markers.map((m) => [m.id, m]));
  const sheetMarkerId = SHEET_MARKER_BASE + info.sheet;

  // Correspondences page(mm) -> image(px)
  const byId = new Map<number, Detected>();
  const src: Pt[] = [], dst: Pt[] = [];
  for (const d of detected) {
    let center: Pt | null = null;
    if (posMarkers.has(d.id)) center = posMarkers.get(d.id)!.center;
    else if (d.id === sheetMarkerId) center = L.sheetMarker.center;
    if (!center) continue;
    byId.set(d.id, d);
    markerCornersMm(center, L.markerSize).forEach((p, k) => { src.push(p); dst.push(d.corners[k]); });
  }
  const expected = L.markers.length + 1;
  base.markersExpected = expected;
  base.markersFound = byId.size;
  if (byId.size < 2) return { ...base, info, error: `Only ${byId.size} marker${byId.size === 1 ? '' : 's'} found. Rescan with the whole sheet flat and in view.` };

  const diag = Math.hypot(img.width, img.height);
  const global = robustHomography(src, dst, Math.max(4, diag * 0.004));
  if (!global) return { ...base, info, error: 'Could not work out the sheet’s position.' };

  const frames: ScanResult['frames'] = [];
  const perSheet = info.cols * info.rows;
  for (let k = 0; k < L.cells.length; k++) {
    const index = info.sheet * perSheet + k;
    if (index >= info.total) break;
    const r = Math.floor(k / info.cols), c = k % info.cols;
    const H = localHomography(L, byId, c, r, global.H);
    const bmp = await sampleCell(img, L, k, H, opts);
    frames.push({ index, bitmap: bmp });
  }

  const overlay = await drawOverlay(img, L, byId, global.H);
  const reveal = await revealData(img, L, byId, global.H, frames.length);
  return { ok: true, info, frames, markersFound: byId.size, markersExpected: expected, rmsPx: global.rms, overlay, qrRead, reveal };
}

function localHomography(L: SheetLayout, found: Map<number, Detected>, c: number, r: number, fallback: H): H {
  const src: Pt[] = [], dst: Pt[] = [];
  // The four corner markers of this cell plus the ring around them, nearest first.
  const ids: number[] = [];
  for (let dj = 0; dj <= 1; dj++) for (let di = 0; di <= 1; di++) ids.push((r + dj) * (L.cols + 1) + (c + di));
  const near = ids.filter((id) => found.has(id));
  if (near.length < 3) return fallback;
  for (const id of near) {
    const m = L.markers[id];
    markerCornersMm(m.center, L.markerSize).forEach((p, k) => { src.push(p); dst.push(found.get(id)!.corners[k]); });
  }
  const local = robustHomography(src, dst, 1e9);
  if (!local) return fallback;
  // Guard against a bad local fit: the cell corners must stay close to the global estimate.
  const cell = L.cells[r * L.cols + c];
  const corners = [{ x: cell.x, y: cell.y }, { x: cell.x + cell.w, y: cell.y }, { x: cell.x + cell.w, y: cell.y + cell.h }, { x: cell.x, y: cell.y + cell.h }];
  const sizePx = dist(apply(fallback, corners[0]), apply(fallback, corners[2]));
  const drift = Math.max(...corners.map((p) => dist(apply(local.H, p), apply(fallback, p))));
  return drift > sizePx * 0.15 ? fallback : local.H;
}

async function sampleCell(img: ImageData, L: SheetLayout, k: number, H: H, opts: ScanOptions): Promise<ImageBitmap> {
  const cell = L.cells[k];
  const pxW = dist(apply(H, { x: cell.x, y: cell.y }), apply(H, { x: cell.x + cell.w, y: cell.y }));
  let w = Math.min(opts.maxFrameWidth, Math.max(160, Math.round(pxW)));
  w -= w % 2;
  let h = Math.round(w / L.aspect);
  h -= h % 2;

  const gains = opts.whiteBalance ? paperGains(img, L, k, H) : [1, 1, 1];
  const out = new ImageData(w, h);
  const o = out.data, d = img.data, iw = img.width, ih = img.height;
  for (let y = 0; y < h; y++) {
    const py = cell.y + ((y + 0.5) / h) * cell.h;
    for (let x = 0; x < w; x++) {
      const px = cell.x + ((x + 0.5) / w) * cell.w;
      const wz = H[6] * px + H[7] * py + H[8];
      const sx = (H[0] * px + H[1] * py + H[2]) / wz - 0.5;
      const sy = (H[3] * px + H[4] * py + H[5]) / wz - 0.5;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const fx = sx - x0, fy = sy - y0;
      const oi = (y * w + x) * 4;
      if (x0 < 0 || y0 < 0 || x0 + 1 >= iw || y0 + 1 >= ih) { o[oi] = o[oi + 1] = o[oi + 2] = 255; o[oi + 3] = 255; continue; }
      const i00 = (y0 * iw + x0) * 4, i10 = i00 + 4, i01 = i00 + iw * 4, i11 = i01 + 4;
      for (let ch = 0; ch < 3; ch++) {
        const v = (d[i00 + ch] * (1 - fx) + d[i10 + ch] * fx) * (1 - fy) + (d[i01 + ch] * (1 - fx) + d[i11 + ch] * fx) * fy;
        o[oi + ch] = v * gains[ch];
      }
      o[oi + 3] = 255;
    }
  }
  return createImageBitmap(out);
}

/** Estimate the paper colour from the white gutter around a cell and return per-channel gains. */
function paperGains(img: ImageData, L: SheetLayout, k: number, H: H): [number, number, number] {
  const cell = L.cells[k];
  const g = L.gutter;
  const pts: Pt[] = [];
  for (const t of [0.3, 0.5, 0.7]) {
    pts.push({ x: cell.x + cell.w * t, y: cell.y - g * 0.3 }, { x: cell.x + cell.w * t, y: cell.y + cell.h + g * 0.65 });
    pts.push({ x: cell.x - g * 0.3, y: cell.y + cell.h * t }, { x: cell.x + cell.w + g * 0.3, y: cell.y + cell.h * t });
  }
  const samples: number[][] = [];
  for (const p of pts) {
    const q = apply(H, p);
    const x = Math.round(q.x), y = Math.round(q.y);
    if (x < 2 || y < 2 || x >= img.width - 2 || y >= img.height - 2) continue;
    let r = 0, gg = 0, b = 0, n = 0;
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        const i = ((y + dy) * img.width + x + dx) * 4;
        r += img.data[i]; gg += img.data[i + 1]; b += img.data[i + 2]; n++;
      }
    samples.push([r / n, gg / n, b / n]);
  }
  if (samples.length < 4) return [1, 1, 1];
  // Brightest half: paint that crept into the gutter shouldn't skew the estimate.
  samples.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]));
  const top = samples.slice(0, Math.max(3, Math.ceil(samples.length / 2)));
  const mean = [0, 1, 2].map((ch) => top.reduce((a, s) => a + s[ch], 0) / top.length);
  return mean.map((m) => Math.min(2.5, Math.max(0.8, 248 / Math.max(m, 1)))) as [number, number, number];
}

async function revealData(img: ImageData, L: SheetLayout, found: Map<number, Detected>, H: H, nFrames: number): Promise<ScanReveal> {
  const s = Math.min(1, 900 / Math.max(img.width, img.height));
  const photo = await createImageBitmap(resizeImageData(img, Math.round(img.width * s), Math.round(img.height * s)));
  const sc = (p: Pt) => ({ x: p.x * s, y: p.y * s });
  const markers = [...found.values()]
    .map((d) => d.corners.map(sc))
    .sort((a, b) => a[0].x + a[0].y - (b[0].x + b[0].y));
  const W = L.pageW, Hh = L.pageH;
  const page = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: Hh }, { x: 0, y: Hh }].map((p) => sc(apply(H, p)));
  return { photo, markers, page, pageMm: { w: W, h: Hh }, cellsMm: L.cells.slice(0, nFrames) };
}

async function drawOverlay(img: ImageData, L: SheetLayout, found: Map<number, Detected>, H: H): Promise<ImageBitmap> {
  const s = Math.min(1, 900 / Math.max(img.width, img.height));
  const small = resizeImageData(img, Math.round(img.width * s), Math.round(img.height * s));
  const c = new OffscreenCanvas(small.width, small.height);
  const ctx = c.getContext('2d')!;
  ctx.putImageData(small, 0, 0);
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#e8432d';
  for (const cell of L.cells) {
    const q = [apply(H, { x: cell.x, y: cell.y }), apply(H, { x: cell.x + cell.w, y: cell.y }), apply(H, { x: cell.x + cell.w, y: cell.y + cell.h }), apply(H, { x: cell.x, y: cell.y + cell.h })];
    ctx.beginPath();
    q.forEach((p, i) => (i ? ctx.lineTo(p.x * s, p.y * s) : ctx.moveTo(p.x * s, p.y * s)));
    ctx.closePath();
    ctx.stroke();
  }
  ctx.strokeStyle = '#1fa463';
  for (const d of found.values()) {
    ctx.beginPath();
    d.corners.forEach((p, i) => (i ? ctx.lineTo(p.x * s, p.y * s) : ctx.moveTo(p.x * s, p.y * s)));
    ctx.closePath();
    ctx.stroke();
  }
  return createImageBitmap(c);
}
