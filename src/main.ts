import './styles.css';
import QRCode from 'qrcode';
import { openClip, sampleTimes, extractFrames, exportMp4, exportGif, exportPngZip, type Clip } from './media';
import { computeLayout, suggestGrid, validGrid, type Paper, type Orientation, type SheetInfo } from './layout';
import { applyPrintLook, PRINT_LOOKS, ONION_MODES, type PrintLook, type Onion } from './looks';
import { buildPdf, renderSheetCanvas, type SheetContent } from './sheet';
import { loadImageData, processScan, type ScanResult } from './scan';
import { buildSequence, drawStep, DEFAULT_LOOK, type FrameData, type PlaybackLook, type Step } from './render';
import { openCamera, type CaptureOutcome } from './camera';
import { relayInfo, newRoomCode, phoneUrl, joinRoom } from './pair';
import { mountHero } from './hero';
import * as store from './store';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const $$ = (sel: string, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(sel));

// ---------------- State ----------------

interface PrintSettings { paper: Paper; orientation: Orientation; cols: number; rows: number; auto: boolean; look: PrintLook; fade: number; outline: boolean; onion: Onion }
interface FrameMeta { hold: number; skip: boolean }

const S = {
  clip: null as Clip | null,
  inT: 0,
  outT: 0,
  sampleFps: '12' as string,
  times: [] as number[],
  pulled: [] as ImageBitmap[],
  excluded: new Set<number>(),
  title: '',
  print: { paper: 'A4', orientation: 'portrait', cols: 3, rows: 4, auto: true, look: 'color', fade: 0, outline: true, onion: 'off' } as PrintSettings,
  scans: new Map<number, ImageBitmap>(),
  scanInfo: null as SheetInfo | null, // project info read from the sheets when no clip is loaded
  meta: new Map<number, FrameMeta>(),
  look: structuredClone(DEFAULT_LOOK) as PlaybackLook,
  sheetIndex: 0,
};

const kept = () => S.times.map((_, i) => i).filter((i) => !S.excluded.has(i));
const clipFps = () => (S.sampleFps === 'native' ? Math.round((S.clip?.nativeFps ?? 24) * 100) / 100 : +S.sampleFps);
const hasClipProject = () => !!S.clip && S.times.length > 0;
const total = () => (hasClipProject() ? kept().length : S.scanInfo?.total ?? 0);
const aspect = () => (S.clip ? S.clip.width / S.clip.height : S.scanInfo?.aspect ?? 16 / 9);
const projectFps = () => (hasClipProject() ? clipFps() : S.scanInfo?.fps ?? 12);
const perSheet = () => (hasClipProject() ? S.print.cols * S.print.rows : S.scanInfo ? S.scanInfo.cols * S.scanInfo.rows : 0);
const gridForScan = () => (hasClipProject() ? S.print : S.scanInfo);

function projectId(): string {
  if (!hasClipProject()) return S.scanInfo?.project ?? '';
  const key = [S.clip!.name, S.clip!.file.size, clipFps(), ...kept().map((i) => S.times[i].toFixed(3))].join('|');
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36).toUpperCase().padStart(6, '0').slice(0, 6);
}

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function toast(msg: string, kind: 'ok' | 'err' | 'info' = 'info') {
  const t = $('toast');
  const icon = kind === 'err' ? 'ph-warning-circle' : kind === 'ok' ? 'ph-check-circle' : 'ph-info';
  t.innerHTML = `<i class="ph ${icon}"></i><span></span>`;
  t.querySelector('span')!.textContent = msg;
  t.classList.toggle('err', kind === 'err');
  t.classList.add('on');
  clearTimeout((t as any)._h);
  (t as any)._h = setTimeout(() => t.classList.remove('on'), kind === 'err' ? 6000 : 3200);
}

function progress(id: string, p: number | null) {
  const el = $(id);
  el.classList.toggle('hidden', p === null);
  (el.firstElementChild as HTMLElement).style.width = `${Math.round((p ?? 0) * 100)}%`;
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sheetreel';
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

// ---------------- Steps ----------------

type StepName = 'clip' | 'print' | 'scan' | 'edit';
let current: StepName = 'clip';

function movePill() {
  const active = document.querySelector<HTMLElement>(`.steps button[data-step="${current}"]`);
  const pill = document.querySelector<HTMLElement>('.steps-pill');
  if (!active || !pill) return;
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.transform = `translateX(${active.offsetLeft}px)`;
}
addEventListener('resize', movePill);

function go(step: StepName) {
  if (step === 'print' && !hasClipProject()) return toast('Pull some frames from a clip first.', 'err');
  if (step === 'edit' && !total()) return toast('Load a clip or scan some sheets first.', 'err');
  const changed = step !== current;
  current = step;
  $$('.step').forEach((s) => {
    const on = s.id === `step-${step}`;
    s.classList.toggle('active', on);
    if (on && changed && !reduceMotion) { s.classList.remove('entering'); void s.offsetWidth; s.classList.add('entering'); }
  });
  $$('.steps button').forEach((b) => b.classList.toggle('active', b.dataset.step === step));
  movePill();
  updateProjectLabel();
  if (step === 'print') { refreshGrid(); renderLookPreviews(); renderSheetPreview(); }
  if (step === 'scan') renderScanSummary();
  if (step === 'edit') enterEdit(); else stopPlayback();
  if (changed) window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
}
$$('.steps button').forEach((b) => b.addEventListener('click', () => go(b.dataset.step as StepName)));
document.addEventListener('click', (e) => {
  const g = (e.target as HTMLElement).closest<HTMLElement>('[data-goto]');
  if (g) go(g.dataset.goto as StepName);
});
$('home').addEventListener('click', (e) => { e.preventDefault(); go('clip'); });

function updateProjectLabel() {
  const id = projectId();
  $('projectLabel').textContent = id ? `${S.title || 'Untitled'} / ${total()} frames` : '';
  $$('.steps button').forEach((b) => {
    const s = b.dataset.step;
    b.classList.toggle('done', (s === 'clip' && total() > 0) || (s === 'scan' && S.scans.size > 0));
  });
}

$('newProject').addEventListener('click', async () => {
  if (!confirm('Start a new project? The clip, scans and edits on this device will be cleared.')) return;
  await store.delPrefix('');
  location.href = location.pathname;
});

// ---------------- Drag and drop anywhere ----------------

let dragDepth = 0;
const isVideo = (f: File) => f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name);
addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  $('dropVeilText').textContent = current === 'scan' ? 'Drop scans or photos' : 'Drop a video, or scans of your sheets';
  $('dropVeil').classList.add('on');
});
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropVeil').classList.remove('on'); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('dropVeil').classList.remove('on');
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (!files.length) return;
  const video = files.find(isVideo);
  if (video && current !== 'scan') { go('clip'); loadClip(video); return; }
  const scans = files.filter((f) => !isVideo(f));
  if (scans.length) { go('scan'); addScans(scans); }
});

// ---------------- 1. Clip ----------------

let stopHero: (() => void) | null = null;
function showHero(on: boolean) {
  $('hero').classList.toggle('hidden', !on);
  $('process').classList.toggle('hidden', !on);
  if (on && !stopHero) mountHero($('heroStage')).then((stop) => (stopHero = stop));
  if (!on && stopHero) { stopHero(); stopHero = null; $('heroStage').innerHTML = ''; }
}

$<HTMLInputElement>('clipInput').addEventListener('change', (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) loadClip(f);
  (e.target as HTMLInputElement).value = '';
});
$('swapClip').addEventListener('click', () => $('clipInput').click());

async function loadClip(file: File | Blob, restore = false) {
  try {
    const clip = await openClip(file, (file as File).name);
    S.clip = clip;
    if (!restore) {
      S.inT = 0;
      S.outT = +clip.duration.toFixed(3);
      S.times = []; S.pulled = []; S.excluded.clear(); S.meta.clear();
      S.title = clip.name.replace(/\.[^.]+$/, '');
      S.scanInfo = null;
    }
    const v = $<HTMLVideoElement>('clipVideo');
    v.src = URL.createObjectURL(file);
    showHero(false);
    $('clipEditor').classList.remove('hidden');
    $<HTMLInputElement>('inT').value = String(S.inT);
    $<HTMLInputElement>('outT').value = String(S.outT);
    $<HTMLInputElement>('inT').max = $<HTMLInputElement>('outT').max = String(clip.duration);
    $<HTMLSelectElement>('sampleFps').value = S.sampleFps;
    $('clipMeta').textContent = `${clip.name}\n${clip.width}×${clip.height}, ${clip.duration.toFixed(2)} s, about ${Math.round(clip.nativeFps)} fps${clip.audio ? ', with sound' : ''}`;
    $('clipMeta').style.whiteSpace = 'pre-line';
    updateEstimate();
    syncPrintControls();
    if (!restore) { save(); $('framePicker').classList.add('hidden'); }
  } catch (err: any) {
    toast(err?.message || String(err), 'err');
  }
}

function updateEstimate() {
  if (!S.clip) return;
  const n = sampleTimes(S.inT, S.outT, clipFps()).length;
  const grid = S.print.auto ? suggestGrid(S.print.paper, S.print.orientation, aspect()) : S.print;
  const sheets = Math.ceil(n / (grid.cols * grid.rows));
  $('clipEstimate').textContent = `${n} drawings on ${sheets} sheet${sheets === 1 ? '' : 's'} of ${S.print.paper}`;
  ($('pullFrames') as HTMLButtonElement).disabled = n === 0 || n > 2000;
}

for (const id of ['inT', 'outT'] as const) {
  $(id).addEventListener('input', (e) => {
    const v = Math.max(0, Math.min(S.clip?.duration ?? 0, +(e.target as HTMLInputElement).value || 0));
    if (id === 'inT') S.inT = v; else S.outT = v;
    updateEstimate();
  });
}
$('setIn').addEventListener('click', () => { S.inT = +$<HTMLVideoElement>('clipVideo').currentTime.toFixed(3); $<HTMLInputElement>('inT').value = String(S.inT); updateEstimate(); });
$('setOut').addEventListener('click', () => { S.outT = +$<HTMLVideoElement>('clipVideo').currentTime.toFixed(3); $<HTMLInputElement>('outT').value = String(S.outT); updateEstimate(); });
$('sampleFps').addEventListener('change', (e) => { S.sampleFps = (e.target as HTMLSelectElement).value; updateEstimate(); });

let pullAbort: AbortController | null = null;
$('pullFrames').addEventListener('click', () => pullFrames());

async function pullFrames(keepSelection = false) {
  if (!S.clip) return;
  if (S.outT <= S.inT) return toast('The out point has to be after the in point.', 'err');
  pullAbort?.abort();
  pullAbort = new AbortController();
  const times = keepSelection && S.times.length ? S.times : sampleTimes(S.inT, S.outT, clipFps());
  S.times = times;
  S.pulled = new Array(times.length);
  if (!keepSelection) { S.excluded.clear(); S.meta.clear(); }
  printCache.clear();
  progress('pullProgress', 0);
  $('framePicker').classList.remove('hidden');
  buildStrip();
  if (!keepSelection) $('framePicker').scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  try {
    await extractFrames(S.clip, times, 1000, (i, bmp) => {
      S.pulled[i] = bmp;
      paintThumb(i);
      progress('pullProgress', (i + 1) / times.length);
    }, pullAbort.signal);
  } catch (err: any) {
    toast(`Couldn’t read frames: ${err?.message || err}`, 'err');
  }
  progress('pullProgress', null);
  updateProjectLabel();
  if (!keepSelection) save();
}

let lastClicked = -1;
function buildStrip() {
  const strip = $('frameStrip');
  strip.innerHTML = '';
  S.times.forEach((t, i) => {
    const d = document.createElement('div');
    d.className = 'thumb';
    d.dataset.i = String(i);
    const c = document.createElement('canvas');
    c.width = 192; c.height = Math.round(192 / aspect());
    const label = document.createElement('span');
    label.textContent = `${t.toFixed(2)}s`;
    d.append(c, label);
    strip.append(d);
  });
  updateStripState();
}

function paintThumb(i: number) {
  const d = $('frameStrip').children[i] as HTMLElement | undefined;
  const bmp = S.pulled[i];
  if (!d || !bmp) return;
  const c = d.querySelector('canvas')!;
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  if (!reduceMotion) { d.style.animationDelay = `${Math.min(i, 30) * 12}ms`; d.classList.add('enter'); }
}

function updateStripState() {
  Array.from($('frameStrip').children).forEach((d, i) => d.classList.toggle('off', S.excluded.has(i)));
  $('keptCount').textContent = `${kept().length} of ${S.times.length}`;
  updateProjectLabel();
}

$('frameStrip').addEventListener('click', (e) => {
  const d = (e.target as HTMLElement).closest<HTMLElement>('.thumb');
  if (!d) return;
  const i = +d.dataset.i!;
  const turnOff = !S.excluded.has(i);
  const [a, b] = e.shiftKey && lastClicked >= 0 ? [Math.min(lastClicked, i), Math.max(lastClicked, i)] : [i, i];
  for (let k = a; k <= b; k++) turnOff ? S.excluded.add(k) : S.excluded.delete(k);
  lastClicked = i;
  printCache.clear();
  updateStripState();
  save();
});

$$('[data-pick]').forEach((b) => b.addEventListener('click', () => {
  const p = b.dataset.pick!;
  if (p === 'all') S.excluded.clear();
  else if (p === 'invert') S.times.forEach((_, i) => (S.excluded.has(i) ? S.excluded.delete(i) : S.excluded.add(i)));
  else { S.excluded.clear(); S.times.forEach((_, i) => i % +p !== 0 && S.excluded.add(i)); }
  printCache.clear();
  updateStripState();
  save();
}));

// ---------------- 2. Print ----------------

const printCache = new Map<string, OffscreenCanvas>();

function treated(frame: number): OffscreenCanvas | null {
  const k = kept();
  const idx = k[frame];
  const bmp = S.pulled[idx];
  if (!bmp) return null;
  const p = S.print;
  const key = `${idx}|${p.look}|${p.fade}|${p.onion}`;
  let c = printCache.get(key);
  if (!c) {
    const prev = frame > 0 ? S.pulled[k[frame - 1]] : null;
    const next = frame < k.length - 1 ? S.pulled[k[frame + 1]] : null;
    c = applyPrintLook(bmp, { look: p.look, fade: p.fade, onion: p.onion }, 1100, { prev, next });
    printCache.set(key, c);
  }
  return c;
}

function sheetCount() { return Math.ceil(total() / (S.print.cols * S.print.rows)); }

function sheetInfo(sheet: number): SheetInfo {
  const p = S.print;
  return { project: projectId(), sheet, sheets: sheetCount(), paper: p.paper, orientation: p.orientation, cols: p.cols, rows: p.rows, aspect: aspect(), fps: projectFps(), total: total() };
}

function sheetContent(sheet: number): SheetContent {
  const per = S.print.cols * S.print.rows;
  const frames: (OffscreenCanvas | null)[] = [];
  for (let k = sheet * per; k < Math.min(total(), (sheet + 1) * per); k++) frames.push(treated(k));
  return { info: sheetInfo(sheet), title: S.title || 'Untitled', frames, firstFrameNumber: sheet * per + 1, showOutline: S.print.outline };
}

function refreshGrid() {
  const p = S.print;
  if (p.auto) Object.assign(p, suggestGrid(p.paper, p.orientation, aspect()));
  $<HTMLInputElement>('cols').value = String(p.cols);
  $<HTMLInputElement>('rows').value = String(p.rows);
  $<HTMLInputElement>('cols').disabled = $<HTMLInputElement>('rows').disabled = p.auto;
  const L = computeLayout({ ...p, aspect: aspect() });
  $('gridMeta').textContent = `${p.cols * p.rows} per sheet, ${L.cellW.toFixed(0)}×${L.cellH.toFixed(0)} mm each, ${sheetCount()} sheet${sheetCount() === 1 ? '' : 's'}`;
  S.sheetIndex = Math.min(S.sheetIndex, Math.max(0, sheetCount() - 1));
}

let previewToken = 0;
async function renderSheetPreview(animateIn = false) {
  if (!hasClipProject()) return;
  const token = ++previewToken;
  const sheet = await renderSheetCanvas(sheetContent(S.sheetIndex), 3.2);
  if (token !== previewToken) return;
  const c = $<HTMLCanvasElement>('sheetCanvas');
  c.width = sheet.width; c.height = sheet.height;
  c.getContext('2d')!.drawImage(sheet, 0, 0);
  if (animateIn && !reduceMotion) { c.classList.remove('flip'); void c.offsetWidth; c.classList.add('flip'); }
  $('sheetNav').textContent = `Sheet ${S.sheetIndex + 1} of ${sheetCount()}`;
}

function renderLookPreviews() {
  const k = kept();
  const sample = S.pulled[k[Math.min(k.length - 1, 3)]] ?? S.pulled[k[0]];
  const prev = S.pulled[k[Math.min(k.length - 1, 3) - 1]] ?? null;
  $$('#looks .look').forEach((b) => {
    const c = b.querySelector('canvas')!;
    const ctx = c.getContext('2d')!;
    if (!sample) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); return; }
    const out = applyPrintLook(sample, { look: b.dataset.look as PrintLook, fade: 0, onion: S.print.onion }, 240, { prev });
    ctx.drawImage(out, 0, 0, c.width, c.height);
  });
}

function initPrintControls() {
  const looks = $('looks');
  looks.innerHTML = '';
  for (const l of PRINT_LOOKS) {
    const b = document.createElement('button');
    b.className = 'look';
    b.title = l.hint;
    b.dataset.look = l.id;
    b.innerHTML = `<canvas width="160" height="90"></canvas>${l.label}`;
    b.addEventListener('click', () => { S.print.look = l.id; syncPrintControls(); renderSheetPreview(); save(); });
    looks.append(b);
  }
  const onion = $('onion');
  for (const o of ONION_MODES) {
    const b = document.createElement('button');
    b.textContent = o.label;
    b.dataset.onion = o.id;
    b.addEventListener('click', () => { S.print.onion = o.id; syncPrintControls(); renderLookPreviews(); renderSheetPreview(); save(); });
    onion.append(b);
  }
  const onChange = () => {
    const p = S.print;
    p.paper = $<HTMLSelectElement>('paper').value as Paper;
    p.orientation = $<HTMLSelectElement>('orientation').value as Orientation;
    p.auto = $<HTMLInputElement>('autoGrid').checked;
    const cols = Math.round(+$<HTMLInputElement>('cols').value), rows = Math.round(+$<HTMLInputElement>('rows').value);
    if (!p.auto && validGrid(cols, rows)) { p.cols = cols; p.rows = rows; }
    p.fade = +$<HTMLInputElement>('fade').value;
    p.outline = $<HTMLInputElement>('outline').checked;
    S.title = $<HTMLInputElement>('title').value;
    refreshGrid();
    renderSheetPreview();
    updateEstimate();
    updateProjectLabel();
    save();
  };
  for (const id of ['paper', 'orientation', 'autoGrid', 'cols', 'rows', 'fade', 'outline', 'title']) $(id).addEventListener('change', onChange);
  $('fade').addEventListener('input', onChange);
  $('prevSheet').addEventListener('click', () => { if (S.sheetIndex > 0) { S.sheetIndex--; renderSheetPreview(true); } });
  $('nextSheet').addEventListener('click', () => { if (S.sheetIndex < sheetCount() - 1) { S.sheetIndex++; renderSheetPreview(true); } });
  $('downloadPdf').addEventListener('click', async () => {
    const btn = $<HTMLButtonElement>('downloadPdf');
    if (S.pulled.filter(Boolean).length < S.times.length) return toast('Still pulling frames. One moment.');
    btn.disabled = true;
    progress('pdfProgress', 0);
    try {
      const sheets = Array.from({ length: sheetCount() }, (_, s) => sheetContent(s));
      const bytes = await buildPdf(sheets, (d, n) => progress('pdfProgress', d / n));
      download(new Blob([bytes as BlobPart], { type: 'application/pdf' }), `${slug(S.title)}-${projectId()}-sheets.pdf`);
      toast(`${sheets.length} sheet${sheets.length === 1 ? '' : 's'} ready to print.`, 'ok');
    } catch (err: any) {
      toast(`PDF failed: ${err?.message || err}`, 'err');
    }
    btn.disabled = false;
    progress('pdfProgress', null);
  });
}

function syncPrintControls() {
  const p = S.print;
  $<HTMLSelectElement>('paper').value = p.paper;
  $<HTMLSelectElement>('orientation').value = p.orientation;
  $<HTMLInputElement>('autoGrid').checked = p.auto;
  $<HTMLInputElement>('fade').value = String(p.fade);
  $<HTMLInputElement>('outline').checked = p.outline;
  $<HTMLInputElement>('title').value = S.title;
  $$('#looks .look').forEach((c) => c.classList.toggle('active', c.dataset.look === p.look));
  $$('#onion button').forEach((c) => c.classList.toggle('active', c.dataset.onion === p.onion));
}

// ---------------- 3. Scan ----------------

const results: { name: string; res: ScanResult; note?: string }[] = [];

$('scanInput').addEventListener('change', (e) => { const f = (e.target as HTMLInputElement).files; if (f) addScans(Array.from(f)); (e.target as HTMLInputElement).value = ''; });
const dz = $('scanDrop');
dz.addEventListener('dragover', () => dz.classList.add('over'));
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', () => dz.classList.remove('over'));

async function* imagesFromFile(file: File): AsyncGenerator<{ name: string; img: ImageData }> {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    const pdfjs = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: 3600 / Math.max(vp0.width, vp0.height) });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await page.render({ canvas: c, canvasContext: c.getContext('2d')!, viewport: vp } as any).promise;
      yield { name: `${file.name}, page ${p}`, img: await loadImageData(c) };
    }
    return;
  }
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error(/heic|heif/i.test(file.type + file.name) ? 'This browser can’t open HEIC. Use Safari, or save the photo as JPEG.' : 'Couldn’t open this image.');
  }
  yield { name: file.name, img: await loadImageData(bmp) };
  bmp.close();
}

/** Process one image (a scan page, a photo, a camera frame). */
async function processImage(name: string, img: ImageData): Promise<{ res: ScanResult; note?: string }> {
  const card = addScanCard(name);
  await new Promise((r) => setTimeout(r, 0));
  // Once any sheet has been read, its layout identifies the others even if their QR is unreadable.
  const fallback = hasClipProject() ? ({ ...sheetInfo(0), sheet: undefined } as any) : S.scanInfo ? ({ ...S.scanInfo, sheet: undefined } as any) : undefined;
  let res: ScanResult;
  try {
    res = await processScan(img, { whiteBalance: $<HTMLInputElement>('whiteBalance').checked, maxFrameWidth: 1920 }, fallback);
  } catch (err: any) {
    res = { ok: false, error: err?.message || String(err), frames: [], markersFound: 0, markersExpected: 0, qrRead: false };
  }
  const note = acceptScan(res);
  results.push({ name, res, note });
  fillScanCard(card, name, res, note);
  renderScanSummary();
  updateProjectLabel();
  save();
  return { res, note };
}

let scanQueue: Promise<unknown> = Promise.resolve();
function addScans(files: File[]) {
  const job = scanQueue.then(async () => {
    for (const file of files) {
      try {
        for await (const { name, img } of imagesFromFile(file)) await processImage(name, img);
      } catch (err: any) {
        const card = addScanCard(file.name);
        fillScanCard(card, file.name, { ok: false, error: err?.message || String(err), frames: [], markersFound: 0, markersExpected: 0, qrRead: false });
      }
    }
  });
  scanQueue = job;
  return job;
}

/** Merge a scan's frames into the project. Returns a warning, if any. */
function acceptScan(res: ScanResult): string | undefined {
  if (!res.ok || !res.info) return undefined;
  const pid = projectId();
  if (pid && res.info.project !== pid) {
    if (hasClipProject()) return `This sheet belongs to project ${res.info.project}, not this one. Skipped.`;
    if (S.scanInfo && S.scanInfo.project !== res.info.project) return `This sheet is from a different project (${res.info.project}). Skipped. Start a new project to switch.`;
  }
  if (!hasClipProject() && !S.scanInfo) {
    S.scanInfo = { ...res.info, sheet: 0 };
    S.look.fps = res.info.fps;
  }
  for (const f of res.frames) {
    S.scans.get(f.index)?.close();
    S.scans.set(f.index, f.bitmap);
    saveScan(f.index, f.bitmap);
  }
  if (res.overlay) sheetThumbs.set(res.info.sheet, res.overlay);
  return undefined;
}

function addScanCard(name: string) {
  const d = document.createElement('div');
  d.className = 'scan-item busy';
  d.innerHTML = `<div class="scan-media"><canvas width="400" height="300"></canvas></div><div class="scan-body"><div class="scan-name"></div><div class="status"><i class="ph ph-circle-notch spin"></i>Reading</div></div>`;
  d.querySelector('.scan-name')!.textContent = name;
  $('scanList').prepend(d);
  return d;
}

function fillScanCard(d: HTMLElement, name: string, res: ScanResult, note?: string) {
  d.className = `scan-item ${!res.ok ? 'err' : note || res.markersFound < res.markersExpected ? 'warn' : 'ok'}`;
  const c = d.querySelector('canvas')!;
  if (res.overlay) {
    c.width = res.overlay.width; c.height = res.overlay.height;
    c.getContext('2d')!.drawImage(res.overlay, 0, 0);
  }
  const icon = !res.ok ? 'ph-x-circle' : note ? 'ph-warning' : 'ph-check-circle';
  const status = res.ok
    ? `Sheet ${res.info!.sheet + 1} of ${res.info!.sheets}, ${res.frames.length} frames, ${res.markersFound}/${res.markersExpected} markers${res.qrRead ? '' : ', no QR'}`
    : res.error;
  d.querySelector('.scan-body')!.innerHTML = `<div class="scan-name">${escapeHtml(name)}</div><div class="status"><i class="ph ${icon}"></i>${escapeHtml(status || '')}</div>${note ? `<div class="status"><i class="ph ph-warning"></i>${escapeHtml(note)}</div>` : ''}`;
}

const sheetThumbs = new Map<number, ImageBitmap>();

function sheetsDone(): Set<number> {
  const per = perSheet();
  const done = new Set<number>();
  if (!per) return done;
  for (const i of S.scans.keys()) done.add(Math.floor(i / per));
  return done;
}

function renderScanSummary() {
  const n = total();
  const have = Array.from({ length: n }, (_, i) => S.scans.has(i)).filter(Boolean).length;
  $('tallyHave').textContent = String(have);
  $('tallyOf').textContent = n ? `of ${n} frames` : 'frames scanned';
  const ring = $('tallyRing') as unknown as SVGCircleElement;
  const C = 2 * Math.PI * 52;
  ring.style.strokeDasharray = String(C);
  ring.style.strokeDashoffset = String(C * (1 - (n ? have / n : 0)));
  const slots = $('slots');
  const per = perSheet();
  const sheets = per ? Math.ceil(n / per) : 0;
  const done = sheetsDone();
  if (slots.childElementCount !== Math.max(sheets, 1)) slots.innerHTML = '';
  if (!sheets) {
    slots.innerHTML = `<p class="hint">Scan your first sheet and the rest of the project appears here.</p>`;
  } else {
    for (let s = 0; s < sheets; s++) {
      let el = slots.children[s] as HTMLElement | undefined;
      if (!el) { el = document.createElement('div'); el.className = 'slot'; slots.append(el); }
      const full = done.has(s);
      if (full && !el.classList.contains('full')) {
        el.classList.add('full');
        el.innerHTML = '';
        const thumb = sheetThumbs.get(s);
        if (thumb) {
          const c = document.createElement('canvas');
          c.width = thumb.width; c.height = thumb.height;
          c.getContext('2d')!.drawImage(thumb, 0, 0);
          el.append(c);
        }
      }
      if (!full) { el.classList.remove('full'); el.innerHTML = ''; }
      let label = el.querySelector('.slot-n');
      if (!label) { label = document.createElement('span'); label.className = 'slot-n'; el.append(label); }
      label.textContent = String(s + 1);
    }
  }
  $('toEdit').classList.toggle('hidden', have === 0);
}

// Live camera on this device
$('liveCamera').addEventListener('click', () => startCamera());

async function startCamera() {
  try {
    await openCamera({
      title: hasClipProject() || S.scanInfo ? `${S.title || 'Your project'}` : 'Scan sheets',
      subtitle: total() ? `${sheetsDone().size} of ${Math.ceil(total() / (perSheet() || 1))} sheets in` : 'Sheets are found automatically',
      expectedMarkers: () => { const g = gridForScan(); return g ? (g.cols + 1) * (g.rows + 1) : null; },
      done: sheetsDone,
      onCapture: async (img, hint) => outcomeOf(await processImage(`Camera, sheet ${hint !== null ? hint + 1 : '?'}`, img)),
      onClose: () => renderScanSummary(),
    });
  } catch (err: any) {
    toast(cameraError(err), 'err');
  }
}

function outcomeOf({ res, note }: { res: ScanResult; note?: string }): CaptureOutcome {
  if (!res.ok) return { ok: false, label: res.error?.split('.')[0] || 'Not readable' };
  if (note) return { ok: false, sheet: res.info?.sheet, label: 'Other project' };
  return { ok: true, sheet: res.info!.sheet, label: `Sheet ${res.info!.sheet + 1}: ${res.frames.length} frames` };
}

function cameraError(err: any) {
  const name = err?.name;
  if (name === 'NotAllowedError') return 'Camera permission was refused. Allow it in the browser settings and try again.';
  if (name === 'NotFoundError') return 'No camera found on this device.';
  return err?.message || 'The camera could not start.';
}

// Pair a phone: the phone takes the pictures, this computer does the work
let room: ReturnType<typeof joinRoom> | null = null;
let roomCode = '';
let phoneConnected = false;

relayInfo().then((info) => {
  if (!info || new URLSearchParams(location.search).has('room')) return;
  $('pairPhone').classList.remove('hidden');
  $('pairPhone').addEventListener('click', async () => {
    if (!room) {
      roomCode = newRoomCode();
      room = joinRoom(roomCode, 'desk', {
        onPeer: (c) => {
          phoneConnected = c;
          const st = $('pairStatus');
          st.classList.toggle('ok', c);
          st.innerHTML = c ? '<i class="ph ph-check-circle"></i>Phone connected. Start scanning on it.' : '<i class="ph ph-circle-notch spin"></i>Waiting for your phone…';
          $('pairPhone').innerHTML = c ? '<i class="ph ph-device-mobile-camera"></i>Phone connected' : '<i class="ph ph-device-mobile-camera"></i>Use your phone';
          if (c) setTimeout(() => ($('pairDialog') as HTMLDialogElement).close(), 1200);
        },
        onPhoto: async ({ id }) => {
          try {
            const blob = await room!.fetchPhoto(id);
            const img = await loadImageData(await createImageBitmap(blob));
            if (current !== 'scan') go('scan');
            const out = outcomeOf(await processImage('From your phone', img));
            await room!.message('phone', { id, ...out, project: total() ? { sheets: Math.ceil(total() / (perSheet() || 1)), done: [...sheetsDone()], markers: gridForScan() ? (gridForScan()!.cols + 1) * (gridForScan()!.rows + 1) : null } : null });
            toast(out.ok ? `${out.label} (from your phone)` : `Phone photo: ${out.label}`, out.ok ? 'ok' : 'err');
          } catch (e: any) {
            await room!.message('phone', { id, ok: false, label: 'Could not read' });
          }
        },
      });
    }
    const url = phoneUrl(info, roomCode);
    await QRCode.toCanvas($<HTMLCanvasElement>('pairQr'), url, { margin: 1, width: 440, errorCorrectionLevel: 'M' });
    $('pairUrl').textContent = url;
    ($('pairDialog') as HTMLDialogElement).showModal();
    if (phoneConnected) $('pairStatus').classList.add('ok');
  });
});

// ---------------- Phone side of a pairing ----------------

async function bootRemote(code: string) {
  document.body.classList.add('is-remote');
  $('remote').classList.remove('hidden');
  const status = $('remoteStatus');
  const list = $('remoteList');
  const pending = new Map<string, (o: CaptureOutcome) => void>();
  const done = new Set<number>();
  let markers: number | null = null;
  let sheets = 0;
  const r = joinRoom(code, 'phone', {
    onPeer: (c) => { status.textContent = c ? 'Connected to your computer.' : 'Your computer is not connected. Keep sheetreel open on it.'; },
    onMessage: (m) => {
      if (m?.project) { markers = m.project.markers; sheets = m.project.sheets; m.project.done.forEach((s: number) => done.add(s)); }
      if (m?.ok && typeof m.sheet === 'number') done.add(m.sheet);
      const res = pending.get(m?.id);
      if (res) { pending.delete(m.id); res({ ok: !!m.ok, sheet: m.sheet, label: m.label }); }
      if (m?.ok) {
        const li = document.createElement('li');
        li.innerHTML = `<i class="ph ph-check-circle"></i><span></span>`;
        li.querySelector('span')!.textContent = m.label;
        list.prepend(li);
      }
    },
  });
  status.textContent = 'Connecting…';
  $('remoteCamera').addEventListener('click', async () => {
    try {
      await openCamera({
        title: 'Scanning for your computer',
        subtitle: sheets ? `${done.size} of ${sheets} sheets in` : 'Hold each sheet flat and steady',
        expectedMarkers: () => markers,
        done: () => done,
        onCapture: async (img, hint) => {
          const c = new OffscreenCanvas(img.width, img.height);
          c.getContext('2d')!.putImageData(img, 0, 0);
          const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
          const { id } = await r.sendPhoto(blob, hint);
          return new Promise<CaptureOutcome>((resolve) => {
            pending.set(id, resolve);
            setTimeout(() => { if (pending.delete(id)) resolve({ ok: false, label: 'No answer from your computer' }); }, 30_000);
          });
        },
      });
    } catch (err: any) {
      toast(cameraError(err), 'err');
    }
  });
}

// ---------------- 4. Play and export ----------------

let seq: Step[] = [];
let pos = 0;
let playing = false;
let raf = 0;
let selected = -1;

function frames(): FrameData[] {
  const k = kept();
  return Array.from({ length: total() }, (_, i) => {
    const m = S.meta.get(i) ?? { hold: 1, skip: false };
    return { src: hasClipProject() ? S.pulled[k[i]] ?? null : null, scan: S.scans.get(i) ?? null, hold: m.hold, skip: m.skip };
  });
}

function rebuild() {
  seq = buildSequence(frames(), S.look);
  pos = Math.min(pos, Math.max(0, seq.length - 1));
  $<HTMLInputElement>('scrub').max = String(Math.max(0, seq.length - 1));
  draw();
}

function draw() {
  const c = $<HTMLCanvasElement>('playerCanvas');
  const w = 960, h = Math.round(w / aspect());
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  drawStep(ctx, w, h, seq[pos], pos, S.look);
  $<HTMLInputElement>('scrub').value = String(pos);
  $('posLabel').textContent = `${seq.length ? pos + 1 : 0} / ${seq.length}`;
  const now = seq[pos]?.frame;
  Array.from($('timeline').children).forEach((el, i) => el.classList.toggle('now', i === now));
}

function setPlayIcon() {
  $('playBtn').innerHTML = playing ? '<i class="ph-fill ph-pause"></i>' : '<i class="ph-fill ph-play"></i>';
  $('playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

function play() {
  if (!seq.length) return;
  playing = true;
  setPlayIcon();
  let last = performance.now();
  const tick = (t: number) => {
    if (!playing) return;
    if (t - last >= 1000 / S.look.fps) {
      last = t - ((t - last) % (1000 / S.look.fps));
      pos = (pos + 1) % seq.length;
      draw();
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
}

function stopPlayback() {
  playing = false;
  cancelAnimationFrame(raf);
  setPlayIcon();
}

$('playBtn').addEventListener('click', () => (playing ? stopPlayback() : play()));
$('scrub').addEventListener('input', (e) => { stopPlayback(); pos = +(e.target as HTMLInputElement).value; draw(); });
document.addEventListener('keydown', (e) => {
  if (current !== 'edit' || (e.target as HTMLElement).matches('input, select, textarea') || document.body.classList.contains('cam-open')) return;
  if (e.code === 'Space') { e.preventDefault(); playing ? stopPlayback() : play(); }
  if (e.code === 'ArrowRight') { stopPlayback(); pos = (pos + 1) % Math.max(1, seq.length); draw(); }
  if (e.code === 'ArrowLeft') { stopPlayback(); pos = (pos - 1 + seq.length) % Math.max(1, seq.length); draw(); }
});

const compare = $('compareBtn');
const setView = (v: 'scan' | 'source') => { if (S.look.view === v) return; S.look.view = v; rebuild(); };
compare.addEventListener('pointerdown', () => setView('source'));
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => compare.addEventListener(ev, () => setView('scan')));

function buildTimeline() {
  const tl = $('timeline');
  tl.innerHTML = '';
  frames().forEach((f, i) => {
    const d = document.createElement('div');
    d.className = 'tl';
    d.dataset.i = String(i);
    const c = document.createElement('canvas');
    c.height = 58; c.width = Math.round(58 * aspect());
    const img = f.scan ?? f.src;
    if (img) c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    const n = document.createElement('i');
    n.textContent = String(i + 1);
    d.append(c, n);
    tl.append(d);
  });
  updateTimelineState();
}

function updateTimelineState() {
  const fr = frames();
  Array.from($('timeline').children).forEach((el, i) => {
    el.classList.toggle('missing', !fr[i].scan);
    el.classList.toggle('skip', fr[i].skip);
    el.classList.toggle('sel', i === selected);
    let b = el.querySelector('b');
    if (fr[i].hold > 1) { b ??= el.appendChild(document.createElement('b')); b.textContent = `×${fr[i].hold}`; } else b?.remove();
  });
}

$('timeline').addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('.tl');
  if (!el) return;
  selected = +el.dataset.i!;
  const m = S.meta.get(selected) ?? { hold: 1, skip: false };
  $('frameTools').classList.remove('hidden');
  $('frameToolsLabel').textContent = `Frame ${selected + 1}${S.scans.has(selected) ? '' : ', not scanned'}`;
  $<HTMLSelectElement>('holdSel').value = String(m.hold);
  $<HTMLInputElement>('skipChk').checked = m.skip;
  stopPlayback();
  const at = seq.findIndex((s) => s.frame === selected);
  if (at >= 0) pos = at;
  updateTimelineState();
  draw();
});

function setMeta(patch: Partial<FrameMeta>) {
  if (selected < 0) return;
  S.meta.set(selected, { ...(S.meta.get(selected) ?? { hold: 1, skip: false }), ...patch });
  updateTimelineState();
  rebuild();
  save();
}
$('holdSel').addEventListener('change', (e) => setMeta({ hold: +(e.target as HTMLSelectElement).value }));
$('skipChk').addEventListener('change', (e) => setMeta({ skip: (e.target as HTMLInputElement).checked }));

const lookFields: [string, (v: string) => void, () => string][] = [
  ['fps', (v) => (S.look.fps = Math.max(1, Math.min(60, +v || 12))), () => String(S.look.fps)],
  ['mode', (v) => (S.look.mode = v as any), () => S.look.mode],
  ['missing', (v) => (S.look.missing = v as any), () => S.look.missing],
  ['crop', (v) => (S.look.crop = +v), () => String(S.look.crop)],
  ['boil', (v) => (S.look.boil = +v), () => String(S.look.boil)],
  ['boilEvery', (v) => (S.look.boilEvery = +v), () => String(S.look.boilEvery)],
  ['mix', (v) => (S.look.mix = +v), () => String(S.look.mix)],
  ['blend', (v) => (S.look.blend = v as any), () => S.look.blend],
  ['brightness', (v) => (S.look.adjust.brightness = +v), () => String(S.look.adjust.brightness)],
  ['contrast', (v) => (S.look.adjust.contrast = +v), () => String(S.look.adjust.contrast)],
  ['saturation', (v) => (S.look.adjust.saturation = +v), () => String(S.look.adjust.saturation)],
  ['grain', (v) => (S.look.adjust.grain = +v), () => String(S.look.adjust.grain)],
];

function syncLookControls() {
  for (const [id, , get] of lookFields) ($(id) as HTMLInputElement).value = get();
  $<HTMLInputElement>('reverse').checked = S.look.reverse;
}

for (const [id, set] of lookFields) {
  const el = $(id) as HTMLInputElement;
  el.addEventListener(el.type === 'range' ? 'input' : 'change', () => { set(el.value); rebuild(); save(); });
}
$('reverse').addEventListener('change', (e) => { S.look.reverse = (e.target as HTMLInputElement).checked; rebuild(); save(); });
$('resetLook').addEventListener('click', () => { const fps = S.look.fps; S.look = structuredClone(DEFAULT_LOOK); S.look.fps = fps; syncLookControls(); rebuild(); save(); });

function enterEdit() {
  if (!S.look.fps) S.look.fps = projectFps();
  syncLookControls();
  buildTimeline();
  rebuild();
  const audioOk = !!S.clip?.audio;
  $<HTMLInputElement>('withAudio').disabled = !audioOk;
  if (!audioOk) $<HTMLInputElement>('withAudio').checked = false;
}

$('exportBtn').addEventListener('click', async () => {
  if (!seq.length) return toast('Nothing to export yet.', 'err');
  stopPlayback();
  const fmt = $<HTMLSelectElement>('format').value;
  const repeat = +$<HTMLSelectElement>('repeat').value;
  const chosen = +$<HTMLSelectElement>('outWidth').value;
  const nativeW = S.clip?.width ?? Math.max(...[...S.scans.values()].map((b) => b.width), 960);
  let w = chosen || nativeW;
  if (fmt === 'gif') w = Math.min(w, 720);
  w -= w % 2;
  let h = Math.round(w / aspect());
  h -= h % 2;
  const n = seq.length * repeat;
  const look = { ...S.look, view: 'scan' as const };
  const render = (ctx: CanvasRenderingContext2D, cw: number, ch: number, i: number) => drawStep(ctx, cw, ch, seq[i % seq.length], i, look);
  const btn = $<HTMLButtonElement>('exportBtn');
  btn.disabled = true;
  progress('exportProgress', 0);
  const onProgress = (p: number) => progress('exportProgress', p);
  const name = `${slug(S.title)}-${projectId() || 'reel'}`;
  try {
    if (fmt === 'mp4') {
      const startFrame = kept()[seq[0]?.frame ?? 0];
      const audio = $<HTMLInputElement>('withAudio').checked && S.clip?.audio && hasClipProject() ? { clip: S.clip, start: S.times[startFrame] ?? S.inT } : null;
      download(await exportMp4({ width: w, height: h, fps: S.look.fps, frames: n, render, audio, onProgress }), `${name}.mp4`);
    } else if (fmt === 'gif') {
      download(await exportGif({ width: w, height: h, fps: S.look.fps, frames: n, render, onProgress }), `${name}.gif`);
    } else {
      download(await exportPngZip({ width: w, height: h, frames: n, render, onProgress }), `${name}-frames.zip`);
    }
    $('exportMeta').textContent = `${w}×${h}, ${n} frames, ${(n / S.look.fps).toFixed(2)} s`;
    toast('Exported.', 'ok');
  } catch (err: any) {
    console.error(err);
    toast(`Export failed: ${err?.message || err}`, 'err');
  }
  btn.disabled = false;
  progress('exportProgress', null);
});

// ---------------- Persistence ----------------

let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    try {
      await store.put('project', {
        v: 2,
        clip: S.clip ? { file: S.clip.file, name: S.clip.name } : null,
        inT: S.inT, outT: S.outT, sampleFps: S.sampleFps, times: S.times, excluded: [...S.excluded],
        title: S.title, print: S.print, look: S.look, meta: [...S.meta], scanInfo: S.scanInfo,
        scanned: [...S.scans.keys()],
      });
    } catch (e) { console.warn('save failed', e); }
  }, 400);
}

async function saveScan(i: number, bmp: ImageBitmap) {
  try {
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    await store.put(`scan:${i}`, await c.convertToBlob({ type: 'image/jpeg', quality: 0.95 }));
  } catch (e) { console.warn('scan save failed', e); }
}

async function restore() {
  const p = await store.get<any>('project').catch(() => undefined);
  if (!p) { showHero(true); return; }
  Object.assign(S.print, p.print ?? {});
  Object.assign(S.look, p.look ?? {});
  S.look.view = 'scan';
  S.title = p.title ?? '';
  S.inT = p.inT ?? 0; S.outT = p.outT ?? 0; S.sampleFps = p.sampleFps ?? '12';
  S.excluded = new Set(p.excluded ?? []);
  S.meta = new Map(p.meta ?? []);
  S.scanInfo = p.scanInfo ?? null;
  for (const i of p.scanned ?? []) {
    const blob = await store.get<Blob>(`scan:${i}`);
    if (blob) S.scans.set(i, await createImageBitmap(blob));
  }
  if (p.clip?.file) {
    await loadClip(new File([p.clip.file], p.clip.name, { type: p.clip.file.type }), true);
    if (p.times?.length) { S.times = p.times; await pullFrames(true); }
  } else showHero(true);
  syncPrintControls();
  updateProjectLabel();
  if (total()) toast(`Picked up where you left off: ${S.title || projectId()}.`);
  if (S.scans.size && !hasClipProject()) go('scan');
}

// ---------------- Boot ----------------

initPrintControls();
syncPrintControls();
syncLookControls();
requestAnimationFrame(movePill);
document.fonts?.ready.then(movePill);

const remoteCode = new URLSearchParams(location.search).get('room');
if (remoteCode && /^[A-Z0-9]{4,12}$/.test(remoteCode)) bootRemote(remoteCode);
else restore();

// Test hook (used by the automated end-to-end tests only)
(window as any).__sheetreel = { S, go, loadClip, pullFrames, addScans, whenScansDone: () => scanQueue, results, total, projectId, sheetContent, sheetCount, frames, rebuild, seqLength: () => seq.length, sheetsDone };
