// Live camera: finds a sheet in the viewfinder and captures it on its own once
// it is steady. Sheets already captured are recognised by their sheet marker
// and skipped, so you can just work through a stack of paper.
import { detectMarkers, type Detected } from './markers';
import { SHEET_MARKER_BASE } from './layout';

export interface CaptureOutcome { ok: boolean; sheet?: number; label: string }

export interface CameraOptions {
  title: string;
  subtitle?: string;
  /** Called with a full-resolution frame. Resolve with what happened. */
  onCapture: (img: ImageData, sheetHint: number | null) => Promise<CaptureOutcome>;
  /** Markers expected on one sheet, if known (helps decide when a sheet is fully in view). */
  expectedMarkers?: () => number | null;
  /** Sheets already done (0-based). */
  done: () => Set<number>;
  onClose?: () => void;
}

const ANALYSIS_W = 1280;
const STEADY_FRAMES = 4; // ~0.5 s at the analysis rate
const MOTION_PX = 3; // in analysis pixels

export async function openCamera(opts: CameraOptions): Promise<{ close: () => void }> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(window.isSecureContext ? 'This browser has no camera access.' : 'The camera needs a secure (https) page. Open the https address shown by sheetreel.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
  });
  const track = stream.getVideoTracks()[0];

  const root = document.createElement('div');
  root.className = 'cam';
  root.innerHTML = `
    <video playsinline muted autoplay></video>
    <canvas class="cam-overlay"></canvas>
    <div class="cam-flash"></div>
    <header class="cam-top">
      <button class="cam-icon" data-act="close" aria-label="Close camera"><i class="ph ph-x"></i></button>
      <div class="cam-title"><strong></strong><span></span></div>
      <button class="cam-icon" data-act="torch" aria-label="Torch" hidden><i class="ph ph-flashlight"></i></button>
    </header>
    <div class="cam-hint" aria-live="polite"></div>
    <footer class="cam-bottom">
      <div class="cam-chips"></div>
      <div class="cam-controls">
        <label class="cam-auto"><input type="checkbox" checked /> <span>Auto</span></label>
        <button class="cam-shutter" data-act="shoot" aria-label="Capture now"><svg viewBox="0 0 80 80"><circle class="ring" cx="40" cy="40" r="36" /></svg></button>
        <span class="cam-count">0</span>
      </div>
    </footer>`;
  document.body.append(root);
  document.body.classList.add('cam-open');
  const video = root.querySelector('video')!;
  const overlay = root.querySelector<HTMLCanvasElement>('.cam-overlay')!;
  const hint = root.querySelector<HTMLElement>('.cam-hint')!;
  const chips = root.querySelector<HTMLElement>('.cam-chips')!;
  const ring = root.querySelector<SVGCircleElement>('.ring')!;
  const autoBox = root.querySelector<HTMLInputElement>('.cam-auto input')!;
  const count = root.querySelector<HTMLElement>('.cam-count')!;
  root.querySelector('.cam-title strong')!.textContent = opts.title;
  root.querySelector('.cam-title span')!.textContent = opts.subtitle ?? '';
  video.srcObject = stream;
  await video.play().catch(() => {});

  // Torch, where the device has one
  const caps: any = (track.getCapabilities?.() ?? {});
  const torchBtn = root.querySelector<HTMLButtonElement>('[data-act="torch"]')!;
  let torch = false;
  if (caps.torch) {
    torchBtn.hidden = false;
    torchBtn.addEventListener('click', async () => {
      torch = !torch;
      await track.applyConstraints({ advanced: [{ torch } as any] }).catch(() => {});
      torchBtn.classList.toggle('on', torch);
    });
  }

  const analysis = document.createElement('canvas');
  const actx = analysis.getContext('2d', { willReadFrequently: true })!;
  let closed = false;
  let busy = false;
  let steady = 0;
  let last: Map<number, { x: number; y: number }> | null = null;
  let lastCapture = 0;
  let failed: { sheet: number | null; at: number } | null = null; // back off after a failed read
  let seenSheet: number | null = null;
  let captured = 0;
  let timer = 0;

  const setHint = (text: string, tone: '' | 'good' | 'warn' = '') => {
    if (hint.textContent !== text) hint.textContent = text;
    hint.dataset.tone = tone;
  };
  const setRing = (p: number) => {
    const c = 2 * Math.PI * 36;
    ring.style.strokeDasharray = `${c}`;
    ring.style.strokeDashoffset = `${c * (1 - Math.max(0, Math.min(1, p)))}`;
  };
  setRing(0);
  setHint('Point at a sheet. Keep the black squares in view.');

  function drawOverlay(found: Detected[], scale: number, tone: string) {
    const rect = overlay.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (overlay.width !== Math.round(rect.width * dpr)) { overlay.width = Math.round(rect.width * dpr); overlay.height = Math.round(rect.height * dpr); }
    const ctx = overlay.getContext('2d')!;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    // video uses object-fit: cover
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.max(rect.width / vw, rect.height / vh);
    const ox = (rect.width - vw * s) / 2, oy = (rect.height - vh * s) / 2;
    ctx.lineWidth = 2.5 * dpr;
    ctx.strokeStyle = tone;
    ctx.fillStyle = tone + '33';
    for (const m of found) {
      ctx.beginPath();
      m.corners.forEach((p, i) => {
        const x = (ox + (p.x / scale) * s) * dpr, y = (oy + (p.y / scale) * s) * dpr;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }

  async function capture(sheetHint: number | null) {
    busy = true;
    lastCapture = performance.now();
    root.classList.remove('flash');
    void root.offsetWidth;
    root.classList.add('flash');
    navigator.vibrate?.(30);
    const full = document.createElement('canvas');
    full.width = video.videoWidth; full.height = video.videoHeight;
    const fctx = full.getContext('2d', { willReadFrequently: true })!;
    fctx.drawImage(video, 0, 0);
    const img = fctx.getImageData(0, 0, full.width, full.height);
    const chip = document.createElement('span');
    chip.className = 'cam-chip pending';
    chip.textContent = sheetHint !== null ? `Sheet ${sheetHint + 1}` : 'Reading';
    chips.prepend(chip);
    setHint('Reading the sheet…');
    try {
      const out = await opts.onCapture(img, sheetHint);
      chip.className = `cam-chip ${out.ok ? 'ok' : 'err'}`;
      chip.textContent = out.label;
      if (out.ok) { captured++; count.textContent = String(captured); failed = null; }
      else failed = { sheet: sheetHint, at: performance.now() };
      setHint(out.ok ? 'Got it. Next sheet.' : out.label, out.ok ? 'good' : 'warn');
    } catch (e: any) {
      chip.className = 'cam-chip err';
      chip.textContent = 'Failed';
      failed = { sheet: sheetHint, at: performance.now() };
      setHint(e?.message || 'Something went wrong. Try again.', 'warn');
    }
    steady = 0;
    setRing(0);
    busy = false;
  }

  function tick() {
    if (closed) return;
    if (!busy && video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, ANALYSIS_W / video.videoWidth);
      const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
      if (analysis.width !== w) { analysis.width = w; analysis.height = h; }
      actx.drawImage(video, 0, 0, w, h);
      const found = detectMarkers(actx.getImageData(0, 0, w, h), ANALYSIS_W);
      const sheetMarker = found.find((m) => m.id >= SHEET_MARKER_BASE);
      const sheet = sheetMarker ? sheetMarker.id - SHEET_MARKER_BASE : null;
      const pos = found.filter((m) => m.id < SHEET_MARKER_BASE);
      const expected = opts.expectedMarkers?.() ?? null;
      const enough = expected ? pos.length >= Math.ceil(expected * 0.7) : pos.length >= 6;

      // How much did the markers move since the last look?
      const now = new Map(found.map((m) => [m.id, centre(m)]));
      let motion = Infinity;
      if (last) {
        let sum = 0, n = 0;
        for (const [id, p] of now) { const q = last.get(id); if (q) { sum += Math.hypot(p.x - q.x, p.y - q.y); n++; } }
        if (n) motion = sum / n;
      }
      last = now;

      const already = sheet !== null && opts.done().has(sheet);
      // A sheet that just failed waits until it leaves the frame or 5 s pass
      if (failed && (sheet !== failed.sheet || !found.length) && sheet !== seenSheet) failed = null;
      if (failed && performance.now() - failed.at > 5000) failed = null;
      seenSheet = found.length ? sheet : null;
      let tone = '#9aa3ad';
      if (!found.length) { steady = 0; setHint('Point at a sheet. Keep the black squares in view.'); }
      else if (already) { steady = 0; tone = '#3fb67f'; setHint(`Sheet ${sheet! + 1} is already in. Show the next one.`, 'good'); }
      else if (!enough) { steady = 0; tone = '#f2b544'; setHint('Fit the whole sheet in the frame.', 'warn'); }
      else if (motion > MOTION_PX) { steady = Math.max(0, steady - 1); tone = '#f2b544'; setHint('Hold still…'); }
      else { steady++; tone = '#ff5b3a'; setHint(autoBox.checked ? 'Hold still…' : 'Tap the shutter.'); }
      setRing(already ? 0 : steady / STEADY_FRAMES);
      drawOverlay(found, scale, tone);

      if (autoBox.checked && !already && !failed && enough && steady >= STEADY_FRAMES && performance.now() - lastCapture > 1200) {
        void capture(sheet);
      }
    }
    timer = window.setTimeout(tick, 110);
  }
  tick();

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    stream.getTracks().forEach((t) => t.stop());
    root.classList.add('closing');
    document.body.classList.remove('cam-open');
    setTimeout(() => root.remove(), 220);
    opts.onClose?.();
  }

  root.querySelector('[data-act="close"]')!.addEventListener('click', close);
  root.querySelector('[data-act="shoot"]')!.addEventListener('click', () => {
    if (busy) return;
    const sm = last ? [...last.keys()].find((id) => id >= SHEET_MARKER_BASE) : undefined;
    void capture(sm !== undefined ? sm - SHEET_MARKER_BASE : null);
  });
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey, { once: true });

  return { close };
}

function centre(m: Detected) {
  return { x: (m.corners[0].x + m.corners[2].x) / 2, y: (m.corners[0].y + m.corners[2].y) / 2 };
}
