import type { Pt } from './layout';

/** 3x3 row-major, h[8] = 1. Maps src -> dst. */
export type H = Float64Array;

/**
 * Least-squares homography from >= 4 point pairs (normalised DLT with h33 = 1,
 * solved via the normal equations).
 */
export function fitHomography(src: Pt[], dst: Pt[]): H | null {
  const n = src.length;
  if (n < 4) return null;
  const ns = normaliser(src), nd = normaliser(dst);
  const A: number[][] = [];
  const b: number[] = [];
  for (let k = 0; k < n; k++) {
    const { x, y } = apply(ns.T, src[k]);
    const { x: u, y: v } = apply(nd.T, dst[k]);
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  // Normal equations
  const M = Array.from({ length: 8 }, () => new Array(9).fill(0));
  for (let r = 0; r < A.length; r++) {
    const a = A[r];
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) M[i][j] += a[i] * a[j];
      M[i][8] += a[i] * b[r];
    }
  }
  const h = solve(M);
  if (!h) return null;
  const Hn = new Float64Array([...h, 1]);
  // H = Td^-1 * Hn * Ts
  const out = mul(mul(invert(nd.T)!, Hn), ns.T);
  const s = out[8];
  for (let i = 0; i < 9; i++) out[i] /= s;
  return out;
}

export function apply(H: ArrayLike<number>, p: Pt): Pt {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w };
}

/** Fit, drop the worst outliers, refit. Returns the homography and the RMS error in dst units. */
export function robustHomography(src: Pt[], dst: Pt[], maxErr: number): { H: H; rms: number; inliers: number } | null {
  let s = src, d = dst;
  for (let iter = 0; iter < 3; iter++) {
    const H = fitHomography(s, d);
    if (!H) return null;
    const errs = s.map((p, i) => dist(apply(H, p), d[i]));
    const keep = errs.map((e) => e <= maxErr);
    const kept = keep.filter(Boolean).length;
    if (kept === s.length || kept < 4) {
      const rms = Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / errs.length);
      return { H, rms, inliers: s.length };
    }
    s = s.filter((_, i) => keep[i]);
    d = d.filter((_, i) => keep[i]);
  }
  const H = fitHomography(s, d);
  if (!H) return null;
  const errs = s.map((p, i) => dist(apply(H, p), d[i]));
  return { H, rms: Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / errs.length), inliers: s.length };
}

export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

function normaliser(pts: Pt[]) {
  let cx = 0, cy = 0;
  for (const p of pts) { cx += p.x; cy += p.y; }
  cx /= pts.length; cy /= pts.length;
  let d = 0;
  for (const p of pts) d += Math.hypot(p.x - cx, p.y - cy);
  d = d / pts.length || 1;
  const s = Math.SQRT2 / d;
  return { T: new Float64Array([s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1]) };
}

function mul(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const o = new Float64Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      o[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return o;
}

function invert(m: ArrayLike<number>): Float64Array | null {
  const [a, b, c, d, e, f, g, h, i] = Array.from(m);
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  return new Float64Array([
    A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
  ]);
}

function solve(M: number[][]): number[] | null {
  const n = M.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}
