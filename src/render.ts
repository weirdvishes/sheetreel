// Composites one output frame: scan (or fallback) + crop + boil + mix with source + adjustments.
import { adjustPixels, type Adjust } from './looks';

export interface FrameData { src: ImageBitmap | null; scan: ImageBitmap | null; hold: number; skip: boolean }

export type Missing = 'source' | 'hold' | 'drop';
export type Blend = 'multiply' | 'source-over' | 'screen' | 'overlay' | 'difference';

export interface PlaybackLook {
  fps: number;
  mode: 'loop' | 'pingpong';
  reverse: boolean;
  crop: number; // 0..0.2 of each edge
  boil: number; // 0..1
  boilEvery: number; // new jitter every N output frames
  mix: number; // 0..1 amount of the original frame layered on top
  blend: Blend;
  missing: Missing;
  adjust: Adjust;
  view: 'scan' | 'source';
}

export const DEFAULT_LOOK: PlaybackLook = {
  fps: 12, mode: 'loop', reverse: false, crop: 0.01, boil: 0, boilEvery: 2, mix: 0, blend: 'multiply',
  missing: 'source', adjust: { brightness: 0, contrast: 0, saturation: 0, grain: 0 }, view: 'scan',
};

export interface Step { frame: number; image: ImageBitmap | null; source: ImageBitmap | null }

/** Expand frames into the output sequence: skips, holds, missing scans, reverse, ping-pong. */
export function buildSequence(frames: FrameData[], look: PlaybackLook): Step[] {
  const base: Step[] = [];
  let last: ImageBitmap | null = null;
  frames.forEach((f, i) => {
    if (f.skip) return;
    let image: ImageBitmap | null = look.view === 'source' ? f.src : f.scan;
    if (!image && look.view === 'scan') {
      if (look.missing === 'drop') return;
      image = look.missing === 'source' ? f.src : last ?? f.src;
    }
    if (look.view === 'scan' && f.scan) last = f.scan;
    for (let h = 0; h < Math.max(1, f.hold); h++) base.push({ frame: i, image, source: f.src });
  });
  let seq = look.reverse ? base.slice().reverse() : base;
  if (look.mode === 'pingpong' && seq.length > 2) seq = seq.concat(seq.slice(1, -1).reverse());
  return seq;
}

function rand(seed: number) {
  let t = (seed + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function drawStep(ctx: CanvasRenderingContext2D, w: number, h: number, step: Step | undefined, pos: number, look: PlaybackLook) {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  if (!step?.image) { ctx.restore(); return; }

  const zoom = 1 / Math.max(0.5, 1 - 2 * look.crop);
  const seed = Math.floor(pos / Math.max(1, look.boilEvery));
  const amp = look.boil;
  const dx = (rand(seed * 3 + 1) - 0.5) * amp * w * 0.02;
  const dy = (rand(seed * 3 + 2) - 0.5) * amp * h * 0.02;
  const rot = ((rand(seed * 3 + 3) - 0.5) * amp * 1.2 * Math.PI) / 180;

  const drawCover = (img: ImageBitmap, jitter: boolean) => {
    ctx.save();
    ctx.translate(w / 2 + (jitter ? dx : 0), h / 2 + (jitter ? dy : 0));
    if (jitter) ctx.rotate(rot);
    const s = Math.max(w / img.width, h / img.height) * zoom * (jitter && amp ? 1 + amp * 0.02 : 1);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (-img.width * s) / 2, (-img.height * s) / 2, img.width * s, img.height * s);
    ctx.restore();
  };

  drawCover(step.image, true);
  if (look.mix > 0 && step.source && look.view === 'scan' && step.image !== step.source) {
    ctx.globalAlpha = look.mix;
    ctx.globalCompositeOperation = look.blend;
    drawCover(step.source, false);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
  ctx.restore();
  adjustPixels(ctx, w, h, look.adjust, pos + 1);
}
