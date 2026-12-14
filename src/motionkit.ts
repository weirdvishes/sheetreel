import { animate } from 'motion';
import { fitHomography } from './homography';
import type { Pt } from './layout';

/** Shared motion helpers. Every animation here has a reduced-motion path that just jumps to the end. */

export const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export const SPRING = { type: 'spring' as const, visualDuration: 0.55, bounce: 0.16 };
export const EASE_OUT: [number, number, number, number] = [0.16, 1, 0.3, 1];

export interface Box { left: number; top: number; width: number; height: number }

export interface Flight {
  /** What to draw on the flying card. */
  src: CanvasImageSource;
  /** Where it starts and lands, in viewport coordinates. */
  from: Box;
  to: Box;
  delay?: number;
  radius?: number;
}

let layer: HTMLDivElement | null = null;
let inFlight = 0;

/**
 * Fly copies of images from one place on screen to another, as springs.
 * The copies live on a fixed layer above the page and fade once they land,
 * so whatever is underneath can take over seamlessly.
 */
export async function fly(items: Flight[], opts: { duration?: number; linger?: number } = {}): Promise<void> {
  const list = items.filter((it) => it.from.width > 1 && it.to.width > 1);
  if (reduced() || !list.length) return;
  if (!layer) { layer = document.createElement('div'); layer.className = 'flight-layer'; document.body.append(layer); }
  inFlight++;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const els: HTMLCanvasElement[] = [];
  const runs = list.map((it) => {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(it.to.width * dpr));
    c.height = Math.max(1, Math.round(it.to.height * dpr));
    try { c.getContext('2d')!.drawImage(it.src, 0, 0, c.width, c.height); } catch { /* source not ready */ }
    Object.assign(c.style, { left: `${it.to.left}px`, top: `${it.to.top}px`, width: `${it.to.width}px`, height: `${it.to.height}px`, borderRadius: `${it.radius ?? 4}px` });
    layer!.append(c);
    els.push(c);
    const sx = it.from.width / it.to.width, sy = it.from.height / it.to.height;
    return animate(
      c,
      { x: [it.from.left - it.to.left, 0], y: [it.from.top - it.to.top, 0], scaleX: [sx, 1], scaleY: [sy, 1] },
      { ...SPRING, visualDuration: opts.duration ?? 0.6, delay: it.delay ?? 0 },
    ).finished;
  });
  await Promise.all(runs);
  if (opts.linger) await new Promise((r) => setTimeout(r, opts.linger));
  await animate(els, { opacity: 0 }, { duration: 0.22 }).finished;
  els.forEach((e) => e.remove());
  if (--inFlight === 0 && layer) { layer.remove(); layer = null; }
}

/** Number of flights still running, so tests can wait for the screen to settle. */
export const flying = () => inFlight;

/** Roll a number to a new value (the odometer feel), keeping a suffix. */
export function countTo(el: HTMLElement, to: number, format: (n: number) => string = (n) => String(n)) {
  const from = Number(el.dataset.value ?? to);
  el.dataset.value = String(to);
  if (reduced() || from === to) { el.textContent = format(to); return; }
  (el as any)._count?.stop?.();
  (el as any)._count = animate(from, to, {
    duration: Math.min(0.9, 0.25 + Math.abs(to - from) * 0.004),
    ease: EASE_OUT,
    onUpdate: (v) => (el.textContent = format(Math.round(v))),
  });
}

/** CSS matrix3d that maps quad `src` onto quad `dst` (both 4 points, same order). Use with transform-origin 0 0. */
export function quadMatrix(src: Pt[], dst: Pt[]): string {
  const H = fitHomography(src, dst);
  if (!H) return 'none';
  const n = H[8];
  const m = [H[0], H[3], 0, H[6], H[1], H[4], 0, H[7], 0, 0, 1, 0, H[2], H[5], 0, H[8]].map((v) => v / n);
  return `matrix3d(${m.map((v) => +v.toFixed(8)).join(',')})`;
}

export const lerpPt = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Rectangle of aspect w:h fitted inside a box with padding. */
export function fitRect(boxW: number, boxH: number, w: number, h: number, pad = 0): Box {
  const s = Math.min((boxW - 2 * pad) / w, (boxH - 2 * pad) / h);
  const width = w * s, height = h * s;
  return { left: (boxW - width) / 2, top: (boxH - height) / 2, width, height };
}

export const rectOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
};

/** Sub-rectangle of a box, given a rect in some unit space of size W x H. */
export const subBox = (box: Box, W: number, H: number, r: { x: number; y: number; w: number; h: number }): Box => ({
  left: box.left + (r.x / W) * box.width,
  top: box.top + (r.y / H) * box.height,
  width: (r.w / W) * box.width,
  height: (r.h / H) * box.height,
});
