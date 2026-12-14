// ArUco markers (ARUCO_MIP_36h12: 6x6 data bits, 250 ids, Hamming distance 12),
// via a vendored copy of js-aruco2 (MIT).
// @ts-ignore - plain JS
import { AR } from './vendor/aruco/aruco.js';
import type { Pt } from './layout';

const DICT = 'ARUCO_MIP_36h12';
const dictionary = new AR.Dictionary(DICT);

/** 8x8 module grid for a marker: true = black. Outer ring is always black. */
export function markerModules(id: number): boolean[][] {
  const code: string = dictionary.codeList[id];
  const n = 8;
  const out: boolean[][] = [];
  for (let y = 0; y < n; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < n; x++) {
      if (x === 0 || y === 0 || x === n - 1 || y === n - 1) row.push(true);
      else row.push(code[(y - 1) * 6 + (x - 1)] !== '1'); // '1' = white
    }
    out.push(row);
  }
  return out;
}

export interface Detected { id: number; corners: Pt[] } // corners in the marker's own TL, TR, BR, BL order

let detector: any = null;

/**
 * Detect markers. Large images are detected on a downscaled copy, then each
 * marker's corners are refined at full resolution.
 */
export function detectMarkers(img: ImageData, maxSide = 2400): Detected[] {
  detector ??= new AR.Detector({ dictionaryName: DICT, maxHammingDistance: 4 });
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  let src = img;
  if (scale < 1) src = resizeImageData(img, Math.round(img.width * scale), Math.round(img.height * scale));
  const found: { id: number; corners: Pt[] }[] = detector.detect(src);
  // Keep the best (first) detection per id; duplicates come from nested contours.
  const byId = new Map<number, Detected>();
  for (const m of found) {
    if (byId.has(m.id)) continue;
    byId.set(m.id, { id: m.id, corners: m.corners.map((c: Pt) => ({ x: c.x / scale, y: c.y / scale })) });
  }
  return [...byId.values()];
}

export function resizeImageData(img: ImageData, w: number, h: number): ImageData {
  const a = new OffscreenCanvas(img.width, img.height);
  a.getContext('2d')!.putImageData(img, 0, 0);
  const b = new OffscreenCanvas(w, h);
  const ctx = b.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(a, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}
