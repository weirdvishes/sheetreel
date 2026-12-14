// Draws a contact sheet. One drawing routine feeds both the on-screen preview
// (canvas) and the printable PDF (pdf-lib), so they cannot drift apart.
import QRCode from 'qrcode';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { computeLayout, encodeSheetInfo, MARKER_MM, SHEET_MARKER_BASE, type SheetInfo, type SheetLayout, type Rect } from './layout';
import { markerModules } from './markers';

export interface Painter {
  rect(r: Rect, gray: number): void; // gray 0 = black .. 1 = white
  stroke(r: Rect, gray: number, widthMm: number): void;
  image(img: OffscreenCanvas, r: Rect): Promise<void> | void;
  text(s: string, x: number, y: number, sizeMm: number, gray: number, bold?: boolean): void;
}

export interface SheetContent {
  info: SheetInfo;
  title: string;
  frames: (OffscreenCanvas | null)[]; // one per cell, already treated; null = empty cell
  firstFrameNumber: number; // 1-based number of the first cell
  showOutline: boolean;
}

export async function drawSheet(p: Painter, c: SheetContent) {
  const L = computeLayout(c.info);
  p.rect({ x: 0, y: 0, w: L.pageW, h: L.pageH }, 1);

  // Frames
  for (let k = 0; k < L.cells.length; k++) {
    const cell = L.cells[k];
    const f = c.frames[k];
    if (f) await p.image(f, cell);
    if (c.showOutline || !f) p.stroke(cell, 0.72, 0.2);
    if (f || k < c.frames.length) {
      p.text(String(c.firstFrameNumber + k), cell.x + 0.3, cell.y + cell.h + 3.6, 2.6, 0.45);
    }
  }

  // Registration markers at every grid intersection
  for (const m of L.markers) drawMarker(p, m.id, m.center.x, m.center.y, MARKER_MM);
  drawMarker(p, SHEET_MARKER_BASE + c.info.sheet, L.sheetMarker.center.x, L.sheetMarker.center.y, MARKER_MM);

  // Header
  const hx = L.header.x, hy = L.header.y;
  p.text('sheetreel', hx, hy + 5.2, 5.2, 0, true);
  p.text(c.title.slice(0, 48), hx, hy + 10.5, 3.2, 0.15);
  const first = c.firstFrameNumber, last = c.firstFrameNumber + c.frames.length - 1;
  p.text(`Sheet ${c.info.sheet + 1} of ${c.info.sheets}      Frames ${first}-${last} of ${c.info.total}      ${trim(c.info.fps)} fps      Project ${c.info.project}`, hx, hy + 15.2, 2.8, 0.35);

  // QR with the sheet's identity and layout
  const qr = QRCode.create(encodeSheetInfo(c.info), { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const mod = L.qr.w / n;
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++)
      if (qr.modules.get(y, x)) p.rect({ x: L.qr.x + x * mod, y: L.qr.y + y * mod, w: mod + 0.01, h: mod + 0.01 }, 0);

  p.text('Make anything inside the frames. Keep the black squares clean, flat and visible when you scan.', hx, L.footerY, 2.6, 0.45);
  return L;
}

function drawMarker(p: Painter, id: number, cx: number, cy: number, size: number) {
  const m = markerModules(id);
  const mod = size / 8;
  const x0 = cx - size / 2, y0 = cy - size / 2;
  p.rect({ x: x0, y: y0, w: size, h: size }, 0);
  for (let y = 1; y < 7; y++)
    for (let x = 1; x < 7; x++)
      if (!m[y][x]) p.rect({ x: x0 + x * mod, y: y0 + y * mod, w: mod, h: mod }, 1);
}

const trim = (n: number) => String(Math.round(n * 100) / 100);

// ---- Canvas painter (preview, tests) ----

export function canvasPainter(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, pxPerMm: number): Painter {
  const g = (v: number) => { const c = Math.round(v * 255); return `rgb(${c},${c},${c})`; };
  return {
    rect(r, gray) { ctx.fillStyle = g(gray); ctx.fillRect(r.x * pxPerMm, r.y * pxPerMm, r.w * pxPerMm, r.h * pxPerMm); },
    stroke(r, gray, wmm) { ctx.strokeStyle = g(gray); ctx.lineWidth = Math.max(0.5, wmm * pxPerMm); ctx.strokeRect(r.x * pxPerMm, r.y * pxPerMm, r.w * pxPerMm, r.h * pxPerMm); },
    image(img, r) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(img, r.x * pxPerMm, r.y * pxPerMm, r.w * pxPerMm, r.h * pxPerMm); },
    text(s, x, y, size, gray, bold) {
      ctx.fillStyle = g(gray);
      ctx.font = `${bold ? 700 : 400} ${size * pxPerMm}px Helvetica, Arial, sans-serif`;
      ctx.fillText(s, x * pxPerMm, y * pxPerMm);
    },
  };
}

export async function renderSheetCanvas(c: SheetContent, pxPerMm: number): Promise<OffscreenCanvas> {
  const L = computeLayout(c.info);
  const cv = new OffscreenCanvas(Math.round(L.pageW * pxPerMm), Math.round(L.pageH * pxPerMm));
  const ctx = cv.getContext('2d')!;
  await drawSheet(canvasPainter(ctx, pxPerMm), c);
  return cv;
}

// ---- PDF ----

const PT = 72 / 25.4;

export async function buildPdf(sheets: SheetContent[], onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(sheets[0]?.title || 'sheetreel');
  doc.setCreator('sheetreel');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let done = 0;
  for (const s of sheets) {
    const L: SheetLayout = computeLayout(s.info);
    const page = doc.addPage([L.pageW * PT, L.pageH * PT]);
    const H = L.pageH;
    const col = (g: number) => rgb(g, g, g);
    const pending: Promise<void>[] = [];
    const painter: Painter = {
      rect(r, gray) { page.drawRectangle({ x: r.x * PT, y: (H - r.y - r.h) * PT, width: r.w * PT, height: r.h * PT, color: col(gray) }); },
      stroke(r, gray, wmm) { page.drawRectangle({ x: r.x * PT, y: (H - r.y - r.h) * PT, width: r.w * PT, height: r.h * PT, borderColor: col(gray), borderWidth: wmm * PT }); },
      async image(img, r) {
        const blob = await img.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
        const jpg = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
        page.drawImage(jpg, { x: r.x * PT, y: (H - r.y - r.h) * PT, width: r.w * PT, height: r.h * PT });
      },
      text(str, x, y, size, gray, b) { page.drawText(str, { x: x * PT, y: (H - y) * PT, size: size * PT, font: b ? bold : font, color: col(gray) }); },
    };
    await drawSheet(painter, s);
    await Promise.all(pending);
    onProgress?.(++done, sheets.length);
  }
  return doc.save();
}
