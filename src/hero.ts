// The hero: a real contact sheet (made by the same renderer as your prints)
// holding a hand-drawn bouncing-ball cycle, next to the loop it becomes.
// A highlight walks the printed cells in step with playback.
import { animate, stagger } from 'motion';
import { computeLayout, type SheetInfo } from './layout';
import { renderSheetCanvas } from './sheet';

const FRAMES = 12;
const FW = 480, FH = 270;

function rng(seed: number) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
}

/** One frame of a squash-and-stretch bounce, drawn like ink and gouache on paper. */
function drawBallFrame(i: number, accent: string): OffscreenCanvas {
  const c = new OffscreenCanvas(FW, FH);
  const ctx = c.getContext('2d')!;
  const r = rng(i * 7919 + 13);
  ctx.fillStyle = '#fbfbf8';
  ctx.fillRect(0, 0, FW, FH);
  // paper tooth
  for (let k = 0; k < 900; k++) {
    ctx.fillStyle = `rgba(60,60,50,${r() * 0.05})`;
    ctx.fillRect(r() * FW, r() * FH, 1.4, 1.4);
  }
  const t = i / FRAMES; // 0 = contact
  const ground = FH * 0.82;
  const h = 4 * t * (1 - t); // 0..1 height
  const speed = Math.abs(1 - 2 * t); // fast near the ground
  const R = 34;
  let sx = 1, sy = 1;
  if (i === 0) { sx = 1.38; sy = 0.66; } // squash on contact
  else { sy = 1 + speed * 0.32; sx = 1 / Math.sqrt(sy); } // stretch along motion
  const cx = FW * 0.5 + Math.sin(t * Math.PI * 2) * 6;
  const cy = ground - R * sy - h * FH * 0.56;

  // shadow, smaller and lighter as the ball rises
  ctx.fillStyle = `rgba(30,30,30,${0.18 - h * 0.1})`;
  ctx.beginPath();
  ctx.ellipse(cx, ground + 4, R * (1.25 - h * 0.55) * (i === 0 ? 1.2 : 1), 6 - h * 3, 0, 0, Math.PI * 2);
  ctx.fill();

  // ground line, drawn as a slightly wavering pencil stroke
  ctx.strokeStyle = 'rgba(30,30,30,0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let x = 30; x <= FW - 30; x += 12) {
    const y = ground + 4 + (r() - 0.5) * 1.6;
    x === 30 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();

  // ball fill: flat gouache with a little misregistration
  const wobble = (a: number) => 1 + Math.sin(a * 3 + i) * 0.025 + (r() - 0.5) * 0.03;
  const path = (ox = 0, oy = 0) => {
    ctx.beginPath();
    for (let k = 0; k <= 40; k++) {
      const a = (k / 40) * Math.PI * 2;
      const w = wobble(a);
      const x = cx + ox + Math.cos(a) * R * sx * w;
      const y = cy + oy + Math.sin(a) * R * sy * w;
      k ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  };
  ctx.fillStyle = accent;
  path(3, 2);
  ctx.fill();
  // hatching for shade
  ctx.save();
  path();
  ctx.clip();
  ctx.strokeStyle = 'rgba(20,20,20,0.35)';
  ctx.lineWidth = 1.6;
  for (let k = -R * 2; k < R * 2; k += 7) {
    ctx.beginPath();
    ctx.moveTo(cx + k + R * 0.2, cy + R * 1.4);
    ctx.lineTo(cx + k + R * 1.2, cy - R * 0.2);
    ctx.stroke();
  }
  ctx.restore();
  // ink outline, two passes for a brushy edge
  ctx.strokeStyle = '#16161a';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3.2;
  path();
  ctx.stroke();
  ctx.lineWidth = 1.2;
  path((r() - 0.5) * 2, (r() - 0.5) * 2);
  ctx.stroke();
  // highlight
  ctx.fillStyle = 'rgba(255,255,255,0.85)';
  ctx.beginPath();
  ctx.ellipse(cx - R * 0.35 * sx, cy - R * 0.4 * sy, 7 * sx, 5 * sy, -0.6, 0, Math.PI * 2);
  ctx.fill();
  // speed lines while falling fast
  if (speed > 0.6 && i !== 0) {
    ctx.strokeStyle = 'rgba(22,22,26,0.5)';
    ctx.lineWidth = 2;
    const dir = t < 0.5 ? 1 : -1;
    for (let k = -1; k <= 1; k++) {
      ctx.beginPath();
      ctx.moveTo(cx + k * 14, cy + dir * R * sy * 1.25);
      ctx.lineTo(cx + k * 14, cy + dir * R * sy * (1.25 + speed * 0.9));
      ctx.stroke();
    }
  }
  return c;
}

export async function mountHero(root: HTMLElement) {
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#ff5b3a';
  const frames = Array.from({ length: FRAMES }, (_, i) => drawBallFrame(i, accent));
  const info: SheetInfo = { project: 'DEMO42', sheet: 0, sheets: 1, paper: 'A4', orientation: 'portrait', cols: 3, rows: 4, aspect: 16 / 9, fps: 8, total: FRAMES };
  const sheet = await renderSheetCanvas({ info, title: 'Bouncing ball, 12 drawings', frames, firstFrameNumber: 1, showOutline: true }, 3);
  const L = computeLayout(info);

  root.innerHTML = `
    <div class="hero-sheet"><canvas></canvas><div class="hero-cell"></div></div>
    <div class="hero-screen"><canvas width="${FW}" height="${FH}"></canvas><div class="hero-screen-bar"><i class="ph-fill ph-play"></i><span>8 fps loop</span></div></div>`;
  const sheetEl = root.querySelector<HTMLElement>('.hero-sheet')!;
  const sc = sheetEl.querySelector('canvas')!;
  sc.width = sheet.width; sc.height = sheet.height;
  sc.getContext('2d')!.drawImage(sheet, 0, 0);
  const cellEl = root.querySelector<HTMLElement>('.hero-cell')!;
  const screen = root.querySelector<HTMLCanvasElement>('.hero-screen canvas')!;
  const sctx = screen.getContext('2d')!;

  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const place = (i: number) => {
    const c = L.cells[i];
    cellEl.style.left = `${(c.x / L.pageW) * 100}%`;
    cellEl.style.top = `${(c.y / L.pageH) * 100}%`;
    cellEl.style.width = `${(c.w / L.pageW) * 100}%`;
    cellEl.style.height = `${(c.h / L.pageH) * 100}%`;
  };
  const show = (i: number) => {
    // a little boil, like a real scan of paper
    const r = rng(i * 31 + 7);
    sctx.save();
    sctx.fillStyle = '#fbfbf8';
    sctx.fillRect(0, 0, FW, FH);
    sctx.translate(FW / 2 + (r() - 0.5) * 3, FH / 2 + (r() - 0.5) * 3);
    sctx.rotate((r() - 0.5) * 0.008);
    sctx.drawImage(frames[i], -FW / 2, -FH / 2);
    sctx.restore();
    place(i);
  };
  show(0);

  if (reduce) return () => {};

  animate(sheetEl, { opacity: [0, 1], transform: ['translateY(40px) rotate(-9deg)', 'translateY(0px) rotate(-4deg)'] }, { duration: 0.9, ease: [0.16, 1, 0.3, 1] });
  animate(root.querySelector('.hero-screen')!, { opacity: [0, 1], transform: ['translateY(30px) scale(0.94)', 'translateY(0px) scale(1)'] }, { duration: 0.8, delay: 0.35, ease: [0.16, 1, 0.3, 1] });
  animate('.hero-copy > *', { opacity: [0, 1], transform: ['translateY(18px)', 'translateY(0px)'] }, { duration: 0.7, delay: stagger(0.08), ease: [0.16, 1, 0.3, 1] });

  let i = 0;
  let stop = false;
  let last = 0;
  const loop = (t: number) => {
    if (stop) return;
    if (t - last > 125) { last = t; i = (i + 1) % FRAMES; show(i); }
    requestAnimationFrame(loop);
  };
  setTimeout(() => requestAnimationFrame(loop), 900);
  return () => { stop = true; };
}
