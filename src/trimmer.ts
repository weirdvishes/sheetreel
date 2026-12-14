import { animate } from 'motion';
import { extractFrames, sampleTimes, type Clip } from './media';
import { EASE_OUT, reduced } from './motionkit';

export interface TrimmerOptions {
  clip: Clip;
  video: HTMLVideoElement;
  get: () => { inT: number; outT: number; fps: number };
  set: (inT: number, outT: number) => void;
}

/**
 * Filmstrip trimmer: thumbnails of the whole clip with two brackets you drag.
 * Dragging a bracket (or the window between them) scrubs the video to that
 * point so you see the exact frame you are cutting on. Ticks show where
 * drawings will be pulled, so the density of the sampling is visible.
 */
export function mountTrimmer(root: HTMLElement, o: TrimmerOptions) {
  const dur = o.clip.duration;
  root.innerHTML = `
    <div class="trim-track">
      <div class="trim-strip"></div>
      <canvas class="trim-ticks"></canvas>
      <div class="trim-shade l"></div><div class="trim-shade r"></div>
      <div class="trim-window"></div>
      <div class="trim-head"></div>
      <button class="trim-handle in" role="slider" aria-label="In point"><i></i></button>
      <button class="trim-handle out" role="slider" aria-label="Out point"><i></i></button>
    </div>
    <div class="trim-times"><span class="t-in"></span><span class="t-len"></span><span class="t-out"></span></div>`;
  const track = root.querySelector<HTMLElement>('.trim-track')!;
  const strip = root.querySelector<HTMLElement>('.trim-strip')!;
  const ticks = root.querySelector<HTMLCanvasElement>('.trim-ticks')!;
  const win = root.querySelector<HTMLElement>('.trim-window')!;
  const head = root.querySelector<HTMLElement>('.trim-head')!;
  const hIn = root.querySelector<HTMLElement>('.trim-handle.in')!;
  const hOut = root.querySelector<HTMLElement>('.trim-handle.out')!;
  const [shL, shR] = Array.from(root.querySelectorAll<HTMLElement>('.trim-shade'));
  const [tIn, tLen, tOut] = Array.from(root.querySelectorAll<HTMLElement>('.trim-times span'));

  // Thumbnails across the whole clip
  const abort = new AbortController();
  const n = Math.max(6, Math.min(14, Math.round(track.clientWidth / 70) || 10));
  const times = Array.from({ length: n }, (_, i) => Math.min(dur - 1e-3, ((i + 0.5) / n) * dur));
  const cells = times.map(() => {
    const cv = document.createElement('canvas');
    strip.append(cv);
    return cv;
  });
  extractFrames(o.clip, times, 200, (i, bmp) => {
    const cv = cells[i];
    cv.width = bmp.width; cv.height = bmp.height;
    cv.getContext('2d')!.drawImage(bmp, 0, 0);
    bmp.close();
    if (!reduced()) animate(cv, { opacity: [0, 1] }, { duration: 0.35, delay: i * 0.02 });
  }, abort.signal).catch(() => {});

  const pct = (t: number) => `${(t / dur) * 100}%`;
  const fmt = (t: number) => `${t.toFixed(2)} s`;

  function draw() {
    const { inT, outT, fps } = o.get();
    hIn.style.left = win.style.left = shL.style.width = pct(inT);
    hOut.style.left = pct(outT);
    win.style.width = `${((outT - inT) / dur) * 100}%`;
    shR.style.left = pct(outT);
    tIn.textContent = fmt(inT);
    tOut.textContent = fmt(outT);
    tLen.textContent = `${fmt(Math.max(0, outT - inT))} selected`;
    hIn.setAttribute('aria-valuenow', inT.toFixed(2));
    hOut.setAttribute('aria-valuenow', outT.toFixed(2));
    // Sample ticks
    const w = track.clientWidth, h = 10, dpr = Math.min(2, devicePixelRatio || 1);
    ticks.width = Math.max(1, Math.round(w * dpr)); ticks.height = h * dpr;
    const ctx = ticks.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = getComputedStyle(root).getPropertyValue('--accent') || '#ff5b3a';
    const ts = sampleTimes(inT, outT, fps);
    const step = Math.max(1, Math.ceil(ts.length / (w / 2.5)));
    for (let i = 0; i < ts.length; i += step) ctx.fillRect(Math.round((ts[i] / dur) * w), 2, 1.5, h - 4);
  }

  // Video playhead
  let raf = 0;
  const follow = () => {
    head.style.left = pct(o.video.currentTime || 0);
    if (!o.video.paused) raf = requestAnimationFrame(follow);
  };
  const onTime = () => { cancelAnimationFrame(raf); follow(); };
  o.video.addEventListener('play', onTime);
  o.video.addEventListener('seeked', onTime);
  o.video.addEventListener('timeupdate', onTime);

  // Seeking is throttled to one request per frame while dragging
  let seekTo: number | null = null;
  const seek = (t: number) => {
    if (seekTo === null) requestAnimationFrame(() => { if (seekTo !== null) o.video.currentTime = seekTo; seekTo = null; });
    seekTo = t;
  };

  const timeAt = (clientX: number) => {
    const r = track.getBoundingClientRect();
    return Math.max(0, Math.min(dur, ((clientX - r.left) / r.width) * dur));
  };
  const minGap = () => Math.min(dur, 1 / Math.max(1, o.get().fps));

  function drag(el: HTMLElement, kind: 'in' | 'out' | 'window') {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      o.video.pause();
      const start = o.get();
      const t0 = timeAt(e.clientX);
      root.classList.add('dragging');
      el.classList.add('active');
      const move = (ev: PointerEvent) => {
        const t = timeAt(ev.clientX);
        let { inT, outT } = start;
        if (kind === 'in') inT = Math.min(t, outT - minGap());
        else if (kind === 'out') outT = Math.max(t, inT + minGap());
        else {
          const len = outT - inT;
          inT = Math.max(0, Math.min(dur - len, start.inT + (t - t0)));
          outT = inT + len;
        }
        o.set(+inT.toFixed(3), +outT.toFixed(3));
        draw();
        seek(kind === 'out' ? outT : inT);
      };
      const up = () => {
        el.removeEventListener('pointermove', move);
        root.classList.remove('dragging');
        el.classList.remove('active');
        if (!reduced()) animate(el, { scale: [1.18, 1] }, { type: 'spring', visualDuration: 0.3, bounce: 0.4 });
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up, { once: true });
      el.addEventListener('pointercancel', up, { once: true });
    });
  }
  drag(hIn, 'in');
  drag(hOut, 'out');
  drag(win, 'window');

  // Tap the strip to look at that moment
  track.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('.trim-handle, .trim-window')) return;
    o.video.pause();
    seek(timeAt(e.clientX));
  });

  // Keyboard: arrows nudge a bracket by one drawing, shift for one second
  for (const [el, kind] of [[hIn, 'in'], [hOut, 'out']] as const) {
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : minGap());
      let { inT, outT } = o.get();
      if (kind === 'in') inT = Math.max(0, Math.min(outT - minGap(), inT + d));
      else outT = Math.min(dur, Math.max(inT + minGap(), outT + d));
      o.set(+inT.toFixed(3), +outT.toFixed(3));
      draw();
      seek(kind === 'in' ? inT : outT);
    });
  }

  const ro = new ResizeObserver(() => draw());
  ro.observe(track);
  draw();
  if (!reduced()) animate(track, { opacity: [0, 1], transform: ['translateY(6px)', 'translateY(0px)'] }, { duration: 0.5, ease: EASE_OUT });

  return {
    update: draw,
    destroy() {
      abort.abort();
      ro.disconnect();
      cancelAnimationFrame(raf);
      o.video.removeEventListener('play', onTime);
      o.video.removeEventListener('seeked', onTime);
      o.video.removeEventListener('timeupdate', onTime);
      root.innerHTML = '';
    },
  };
}
