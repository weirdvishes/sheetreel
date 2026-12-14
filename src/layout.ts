// Sheet geometry. Everything is in millimetres on the page, origin top-left.
// The layout is a pure function of a few parameters, which are also printed in
// each sheet's QR code. So a scan can be processed on any device, without the
// original project.

export type Paper = 'A4' | 'Letter' | 'A3';
export type Orientation = 'portrait' | 'landscape';

export const PAPER_MM: Record<Paper, [number, number]> = {
  A4: [210, 297],
  Letter: [215.9, 279.4],
  A3: [297, 420],
};

export interface LayoutParams {
  paper: Paper;
  orientation: Orientation;
  cols: number;
  rows: number;
  aspect: number; // frame width / height
}

export interface Rect { x: number; y: number; w: number; h: number }
export interface Pt { x: number; y: number }

export interface SheetLayout extends LayoutParams {
  pageW: number;
  pageH: number;
  markerSize: number;
  gutter: number;
  cellW: number;
  cellH: number;
  gridX: number; // left edge of the first gutter column
  gridY: number;
  cells: Rect[]; // row-major
  // Grid-intersection markers, id = j * (cols + 1) + i
  markers: { id: number; i: number; j: number; center: Pt }[];
  sheetMarker: { center: Pt }; // sheet number marker in the header
  qr: Rect;
  header: Rect;
  footerY: number;
}

export const MARKER_MM = 7; // black square edge, 8 modules of 0.875 mm
export const GUTTER_MM = 10;
export const MARGIN_MM = 8;
export const HEADER_MM = 22;
export const FOOTER_MM = 7;
export const SHEET_MARKER_BASE = 100; // sheet n is marker id 100 + n
export const MAX_POSITION_MARKERS = 100;

export function pageSize(p: LayoutParams): [number, number] {
  const [w, h] = PAPER_MM[p.paper];
  return p.orientation === 'portrait' ? [w, h] : [h, w];
}

export function computeLayout(p: LayoutParams): SheetLayout {
  const [pageW, pageH] = pageSize(p);
  const g = GUTTER_MM;
  const availW = pageW - 2 * MARGIN_MM;
  const availH = pageH - 2 * MARGIN_MM - HEADER_MM - FOOTER_MM;
  const cwByW = (availW - (p.cols + 1) * g) / p.cols;
  const chByH = (availH - (p.rows + 1) * g) / p.rows;
  const cellW = Math.min(cwByW, chByH * p.aspect);
  const cellH = cellW / p.aspect;
  const gridW = p.cols * cellW + (p.cols + 1) * g;
  const gridH = p.rows * cellH + (p.rows + 1) * g;
  const gridX = MARGIN_MM + (availW - gridW) / 2;
  const gridY = MARGIN_MM + HEADER_MM + (availH - gridH) / 2;

  const cells: Rect[] = [];
  for (let r = 0; r < p.rows; r++)
    for (let c = 0; c < p.cols; c++)
      cells.push({ x: gridX + g + c * (cellW + g), y: gridY + g + r * (cellH + g), w: cellW, h: cellH });

  const markers: SheetLayout['markers'] = [];
  for (let j = 0; j <= p.rows; j++)
    for (let i = 0; i <= p.cols; i++)
      markers.push({
        id: j * (p.cols + 1) + i, i, j,
        center: { x: gridX + g / 2 + i * (cellW + g), y: gridY + g / 2 + j * (cellH + g) },
      });

  const header: Rect = { x: MARGIN_MM, y: MARGIN_MM, w: availW, h: HEADER_MM - 4 };
  const qrSize = header.h;
  const qr: Rect = { x: MARGIN_MM + availW - qrSize, y: MARGIN_MM, w: qrSize, h: qrSize };
  const sheetMarker = { center: { x: qr.x - 4 - MARKER_MM / 2 - 1, y: MARGIN_MM + qrSize / 2 } };

  return {
    ...p, pageW, pageH, markerSize: MARKER_MM, gutter: g, cellW, cellH, gridX, gridY,
    cells, markers, sheetMarker, qr, header, footerY: pageH - MARGIN_MM - 2,
  };
}

export function validGrid(cols: number, rows: number) {
  return cols >= 1 && rows >= 1 && (cols + 1) * (rows + 1) <= MAX_POSITION_MARKERS;
}

/** Suggest a column/row count so frames are a comfortable size to paint on. */
export function suggestGrid(paper: Paper, orientation: Orientation, aspect: number, targetCellMm = 62) {
  let best = { cols: 2, rows: 3, score: Infinity };
  for (let cols = 1; cols <= 6; cols++)
    for (let rows = 1; rows <= 8; rows++) {
      if (!validGrid(cols, rows)) continue;
      const l = computeLayout({ paper, orientation, cols, rows, aspect });
      if (l.cellW < 25) continue;
      const waste = 1 - (cols * rows * l.cellW * l.cellH) / (l.pageW * l.pageH);
      const score = Math.abs(l.cellW - targetCellMm) / targetCellMm + waste;
      if (score < best.score) best = { cols, rows, score };
    }
  return { cols: best.cols, rows: best.rows };
}

// ---- Sheet identity, printed as a QR code on every sheet ----

export interface SheetInfo extends LayoutParams {
  project: string; // short random id
  sheet: number; // 0-based
  sheets: number;
  fps: number; // playback fps the frames were sampled at
  total: number; // total frames in the project
}

export function encodeSheetInfo(s: SheetInfo): string {
  return ['SR1', s.project, s.sheet, s.sheets, s.paper, s.orientation[0], s.cols, s.rows,
    Math.round(s.aspect * 10000), Math.round(s.fps * 100), s.total].join(';');
}

export function decodeSheetInfo(text: string): SheetInfo | null {
  const p = text.split(';');
  if (p.length !== 11 || p[0] !== 'SR1') return null;
  const paper = p[4] as Paper;
  if (!(paper in PAPER_MM)) return null;
  const info: SheetInfo = {
    project: p[1], sheet: +p[2], sheets: +p[3], paper,
    orientation: p[5] === 'l' ? 'landscape' : 'portrait',
    cols: +p[6], rows: +p[7], aspect: +p[8] / 10000, fps: +p[9] / 100, total: +p[10],
  };
  if (![info.sheet, info.sheets, info.cols, info.rows, info.aspect, info.fps, info.total].every(Number.isFinite)) return null;
  if (!validGrid(info.cols, info.rows)) return null;
  return info;
}
