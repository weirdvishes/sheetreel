import { animate, stagger } from 'motion';
import type { ScanReveal } from './scan';
import { fly, fitRect, lerpPt, quadMatrix, rectOf, reduced, subBox, SPRING, type Box } from './motionkit';

const SVG = 'http://www.w3.org/2000/svg';

/**
 * Scan reveal, played inside a scan card:
 *   1. the photo appears and every marker the detector used lights up where it really was,
 *   2. the sheet straightens (the detected outline is warped flat with a CSS homography),
 *   3. each recovered frame flies from its cell into the sheet's slot on the scan board.
 * Everything is driven by real detection data, so it doubles as a picture of what was found.
 */
export async function playReveal(
  media: HTMLElement,
  rv: ScanReveal,
  frames: ImageBitmap[],
  target: () => HTMLElement | null,
  beforeLand: () => void,
): Promise<void> {
  const pw = rv.photo.width, ph = rv.photo.height;
  const mw = media.clientWidth, mh = media.clientHeight;
  media.innerHTML = '';
  media.classList.add('revealed');

  const wrap = document.createElement('div');
  wrap.className = 'reveal-photo';
  Object.assign(wrap.style, { width: `${pw}px`, height: `${ph}px` });
  const c = document.createElement('canvas');
  c.width = pw; c.height = ph;
  c.getContext('2d')!.drawImage(rv.photo, 0, 0);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${pw} ${ph}`);
  svg.setAttribute('width', String(pw));
  svg.setAttribute('height', String(ph));
  const polys = rv.markers.map((q) => {
    const p = document.createElementNS(SVG, 'polygon');
    p.setAttribute('points', q.map((v) => `${v.x},${v.y}`).join(' '));
    p.setAttribute('class', 'mk');
    svg.append(p);
    return p;
  });
  wrap.append(c, svg);
  media.append(wrap);

  // Start: the whole photo, contained in the card. End: the sheet, flat and centred.
  const fit = fitRect(mw, mh, pw, ph);
  const start = rv.page.map((p) => ({ x: fit.left + (p.x / pw) * fit.width, y: fit.top + (p.y / ph) * fit.height }));
  const flat = fitRect(mw, mh, rv.pageMm.w, rv.pageMm.h, 10);
  const end = [
    { x: flat.left, y: flat.top }, { x: flat.left + flat.width, y: flat.top },
    { x: flat.left + flat.width, y: flat.top + flat.height }, { x: flat.left, y: flat.top + flat.height },
  ];
  const photoCorners = [{ x: 0, y: 0 }, { x: pw, y: 0 }, { x: pw, y: ph }, { x: 0, y: ph }];
  const setT = (t: number) => {
    wrap.style.transform = quadMatrix(rv.page, rv.page.map((_, i) => lerpPt(start[i], end[i], t)));
    // Crop towards the sheet as it flattens, so the background never smears.
    const clip = photoCorners.map((p, i) => lerpPt(p, rv.page[i], Math.min(1, t * 1.6)));
    c.style.clipPath = `polygon(${clip.map((p) => `${p.x}px ${p.y}px`).join(',')})`;
  };

  const sheetBox = (): Box => {
    const m = rectOf(media);
    return { left: m.left + flat.left, top: m.top + flat.top, width: flat.width, height: flat.height };
  };

  if (reduced()) {
    setT(1);
    polys.forEach((p) => p.classList.add('on', 'rest'));
    beforeLand();
    return;
  }

  setT(0);
  await animate(c, { opacity: [0, 1] }, { duration: 0.25 }).finished;
  const per = Math.min(0.035, 0.6 / Math.max(1, polys.length));
  await animate(polys, { opacity: [0, 1], strokeWidth: [Math.max(6, pw / 60), Math.max(2, pw / 220)] }, { duration: 0.35, delay: stagger(per) }).finished;
  await animate(0, 1, { ...SPRING, visualDuration: 0.75, bounce: 0.1, onUpdate: setT }).finished;
  setT(1);
  animate(polys, { opacity: 0.35 }, { duration: 0.3 });

  // Frames fly from their cells on the flattened sheet to the same cells in the slot.
  const slot = target();
  beforeLand();
  if (!slot) return;
  const from = sheetBox();
  const to = rectOf(slot);
  const onScreen = (b: Box) => b.top < innerHeight && b.top + b.height > 0;
  if (!onScreen(from) && !onScreen(to)) return;
  const W = rv.pageMm.w, H = rv.pageMm.h;
  await fly(
    frames.map((f, k) => ({
      src: f,
      from: subBox(from, W, H, rv.cellsMm[k]),
      to: subBox(to, W, H, rv.cellsMm[k]),
      delay: k * 0.03,
      radius: 2,
    })),
    { duration: 0.55 },
  );
}
