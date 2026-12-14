// End-to-end: synthetic clip -> frames -> PDF -> simulated flatbed + phone scans -> rebuild -> MP4/GIF/ZIP.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const OUT = 'test-output';
mkdirSync(OUT, { recursive: true });

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
  for (const d of dirs) {
    const p = join(base, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    if (existsSync(p)) return p;
  }
  return undefined;
}

const server = await createServer({ server: { port: 5199, host: '127.0.0.1' }, logLevel: 'warn' });
const BASE = 'https://127.0.0.1:5199';
await server.listen();
const browser = await chromium.launch({ executablePath: findChrome(), args: ['--autoplay-policy=no-user-gesture-required'] });
const ctxA = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true, colorScheme: 'dark' });
const page = await ctxA.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.addInitScript(() => {
  const orig = URL.createObjectURL;
  window.__blobs = [];
  URL.createObjectURL = (b) => { if (b instanceof Blob) window.__blobs.push(b); return orig(b); };
  HTMLAnchorElement.prototype.click = function () { window.__downloads = (window.__downloads || []).concat(this.download); };
});

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };
const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
const t0 = Date.now();

try {
  await page.goto(BASE + '/');
  await page.waitForTimeout(1500);
  await shot('0-hero-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(300);
  await shot('0-hero-light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => window.__sheetreel);

  // 1. Clip
  const clipInfo = await page.evaluate(async () => {
    const gen = await import('/tests/gen.ts');
    const blob = await gen.makeVideo(2.5, 24, 640, 360);
    const app = window.__sheetreel;
    await app.loadClip(new File([blob], 'test-clip.mp4', { type: 'video/mp4' }));
    app.S.sampleFps = '12';
    document.getElementById('sampleFps').value = '12';
    await app.pullFrames();
    return { total: app.total(), pulled: app.S.pulled.filter(Boolean).length, dur: app.S.clip.duration, audio: !!app.S.clip.audio, id: app.projectId() };
  });
  console.log('clip', clipInfo);
  check(clipInfo.total === 30 && clipInfo.pulled === 30, `pulled 30 frames at 12 fps from a 2.5 s clip, no duplicate at the end (got ${clipInfo.pulled})`);
  check(clipInfo.audio, 'clip audio track detected');

  // Filmstrip trimmer: drag the out bracket in, then all the way back out
  await page.waitForFunction(() => document.querySelectorAll('.trim-strip canvas').length >= 6);
  await page.locator('#clipEditor').scrollIntoViewIfNeeded();
  const track = await page.locator('.trim-track').boundingBox();
  let outH = await page.locator('.trim-handle.out').boundingBox();
  await page.mouse.move(outH.x + outH.width / 2, outH.y + outH.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width * 0.6, outH.y + outH.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(1000);
  const trimmed = await page.evaluate(() => ({ out: window.__sheetreel.S.outT, field: +document.getElementById('outT').value, n: document.querySelector('#clipEstimate [data-k="n"]').textContent, sheets: document.querySelectorAll('.paper-stack i').length }));
  check(trimmed.out > 1.3 && trimmed.out < 1.7 && trimmed.field === trimmed.out && +trimmed.n >= 15 && +trimmed.n <= 21, `dragging the out bracket trims the clip and the count rolls down (${JSON.stringify(trimmed)})`);
  await shot('1-trimmer');
  outH = await page.locator('.trim-handle.out').boundingBox();
  await page.mouse.move(outH.x + outH.width / 2, outH.y + outH.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width + 60, outH.y + outH.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(1000);
  const untrimmed = await page.evaluate(() => ({ out: window.__sheetreel.S.outT, dur: +window.__sheetreel.S.clip.duration.toFixed(3), n: document.querySelector('#clipEstimate [data-k="n"]').textContent }));
  check(untrimmed.out === untrimmed.dur && untrimmed.n === '30', `dragging it back restores the whole clip (${JSON.stringify(untrimmed)})`);
  await shot('1-clip');

  // Drop every 10th frame via the UI to exercise selection
  await page.click('.thumb[data-i="29"]');
  const afterDrop = await page.evaluate(() => window.__sheetreel.total());
  check(afterDrop === 29, `clicking a frame drops it (${afterDrop} kept)`);
  await page.click('.thumb[data-i="29"]');

  // 2. Print: kept frames fly into their cells on the sheet
  await page.locator('#frameStrip').scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    window.__flights = 0;
    new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => n.classList?.contains('flight-layer') && window.__flights++))).observe(document.body, { childList: true });
  });
  await page.click('.steps button[data-step="print"]');
  await page.waitForTimeout(250);
  await shot('2-journey-midflight');
  await page.evaluate(() => window.__sheetreel.settle());
  const journey = await page.evaluate(() => ({ flights: window.__flights, left: !!document.querySelector('.flight-layer'), opacity: getComputedStyle(document.getElementById('sheetCanvas')).opacity }));
  check(journey.flights >= 1 && !journey.left && journey.opacity === '1', `frames fly from the strip into the sheet and the copies clean up (${JSON.stringify(journey)})`);
  await page.click('.look[data-look="faded"]');
  await page.waitForTimeout(300);
  await shot('2-print-faded');
  await page.click('.look[data-look="lines"]');
  await page.waitForTimeout(300);
  await shot('2-print-lines');
  // Onion skin: with trace lines the print is grey, so any blue ink comes from the onion layer
  const blueOff = await page.evaluate(async () => (await import('/tests/gen.ts')).hasBlueInk(document.getElementById('sheetCanvas')));
  await page.click('#onion button[data-onion="prev"]');
  await page.waitForTimeout(600);
  const blueOn = await page.evaluate(async () => (await import('/tests/gen.ts')).hasBlueInk(document.getElementById('sheetCanvas')));
  check(blueOn > 2000 && blueOn > blueOff * 5, `onion skin draws the previous frame in non-photo blue (${blueOff} → ${blueOn} blue pixels)`);
  await shot('2-print-onion');
  await page.click('#onion button[data-onion="off"]');
  await page.click('.look[data-look="color"]');
  const grid = await page.evaluate(() => ({ ...window.__sheetreel.S.print, sheets: window.__sheetreel.sheetCount() }));
  console.log('grid', grid);
  await page.evaluate(() => { window.__blobs = []; });
  await page.click('#downloadPdf');
  await page.waitForFunction(() => window.__blobs.some((b) => b.type === 'application/pdf'), null, { timeout: 60000 });
  const pdfSize = await page.evaluate(() => window.__blobs.find((b) => b.type === 'application/pdf').size);
  check(pdfSize > 50000, `PDF generated (${(pdfSize / 1024).toFixed(0)} KB, ${grid.sheets} sheets)`);
  await shot('2-print');

  // Save the PDF for a human look
  const pdfB64 = await page.evaluate(async () => {
    const b = window.__blobs.find((x) => x.type === 'application/pdf');
    const u8 = new Uint8Array(await b.arrayBuffer());
    let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    window.__pdf = u8;
    return btoa(s);
  });
  writeFileSync(`${OUT}/sheets.pdf`, Buffer.from(pdfB64, 'base64'));

  // 3a. Flatbed scans (clean, 200 dpi)
  await page.click('.steps button[data-step="scan"]');
  const measure = () => page.evaluate(async () => {
    const gen = await import('/tests/gen.ts');
    const app = window.__sheetreel;
    const fr = app.frames();
    let minCorr = 1, misordered = 0, missing = 0;
    for (let i = 0; i < fr.length; i++) {
      if (!fr[i].scan) { missing++; continue; }
      const c = gen.similarity(fr[i].scan, fr[i].src);
      minCorr = Math.min(minCorr, c);
      let best = -1, bestC = -2;
      for (let j = 0; j < fr.length; j++) { const cj = gen.similarity(fr[i].scan, fr[j].src); if (cj > bestC) { bestC = cj; best = j; } }
      if (best !== i) misordered++;
    }
    return { minCorr: +minCorr.toFixed(3), misordered, missing, n: fr.length, results: app.results.map((r) => ({ ok: r.res.ok, sheet: r.res.info?.sheet, m: `${r.res.markersFound}/${r.res.markersExpected}`, rms: r.res.rmsPx?.toFixed(2), qr: r.res.qrRead, err: r.res.error, note: r.note })) };
  });

  let ms = Date.now();
  await page.evaluate(async () => {
    const gen = await import('/tests/gen.ts');
    const pages = await gen.pdfToCanvases(window.__pdf, 200);
    const files = await Promise.all(pages.map(async (c, i) => new File([await new Promise((r) => c.toBlob(r, 'image/png'))], `flatbed-${i + 1}.png`, { type: 'image/png' })));
    window.__pageCanvases = pages;
    window.__sheetreel.addScans(files.reverse()); // out of order on purpose
    await window.__sheetreel.whenScansDone();
  });
  const flat = await measure();
  console.log('flatbed', JSON.stringify(flat, null, 1), `${Date.now() - ms} ms`);
  check(flat.missing === 0, `flatbed: every frame recovered (${flat.n - flat.missing}/${flat.n})`);
  check(flat.misordered === 0, `flatbed: frames in the right order regardless of page order (${flat.misordered} misplaced)`);
  check(flat.minCorr > 0.95, `flatbed: frames line up with the originals (min correlation ${flat.minCorr})`);
  await page.evaluate(() => window.__sheetreel.settle());
  const reveal = await page.evaluate(() => ({ cards: document.querySelectorAll('.reveal-photo').length, markers: document.querySelectorAll('.reveal-photo .mk').length, full: document.querySelectorAll('.slot.full canvas').length, left: !!document.querySelector('.flight-layer') }));
  check(reveal.cards >= 3 && reveal.markers > 30 && reveal.full === 3 && !reveal.left, `scan reveal: markers light up, sheets straighten, frames land in their slots (${JSON.stringify(reveal)})`);
  await shot('3-scan-reveal');
  await shot('3-scan-flatbed');

  // 3b. Phone photos: rotated (one upside down), perspective, bent, uneven light, noise, blur, painted over
  await page.evaluate(() => { const a = window.__sheetreel; a.S.scans.clear(); a.results.length = 0; document.getElementById('scanList').innerHTML = ''; });
  ms = Date.now();
  await page.evaluate(async (grid) => {
    const gen = await import('/tests/gen.ts');
    const app = window.__sheetreel;
    const layout = { paper: grid.paper, orientation: grid.orientation, cols: grid.cols, rows: grid.rows, aspect: 640 / 360 };
    const quads = [
      [[420, 260], [2020, 330], [2080, 2980], [330, 2900]], // slight rotation + keystone
      [[2050, 2950], [380, 3010], [300, 300], [1990, 220]], // upside down
      [[520, 420], [1900, 300], [2150, 3050], [260, 2850]], // strong perspective
    ];
    const files = [];
    for (let i = 0; i < window.__pageCanvases.length; i++) {
      const c = window.__pageCanvases[i];
      gen.paintOver(c, layout, 7 + i);
      const blob = await gen.simulatePhoto(c, { outW: 2400, outH: 3200, quad: quads[i % quads.length], bend: 9, light: 0.55, noise: 16, blur: 1.1, seed: i + 1 });
      files.push(new File([blob], `phone-${i + 1}.jpg`, { type: 'image/jpeg' }));
    }
    window.__phoneFiles = files;
    app.addScans(files);
    await app.whenScansDone();
  }, grid);
  const phone = await measure();
  console.log('phone', JSON.stringify(phone, null, 1), `${Date.now() - ms} ms`);
  check(phone.missing === 0, `phone: every frame recovered (${phone.n - phone.missing}/${phone.n})`);
  check(phone.misordered === 0, `phone: right order, incl. an upside-down sheet (${phone.misordered} misplaced)`);
  check(phone.minCorr > 0.8, `phone: frames still line up under paint, bend, blur and noise (min correlation ${phone.minCorr})`);
  await shot('3-scan-phone');
  // Save one simulated photo for a human look
  const photoB64 = await page.evaluate(async () => { const u8 = new Uint8Array(await window.__phoneFiles[1].arrayBuffer()); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); });
  writeFileSync(`${OUT}/phone-photo-upside-down.jpg`, Buffer.from(photoB64, 'base64'));

  // 3c. QR destroyed: falls back to the sheet marker + current project
  const noQr = await page.evaluate(async (grid) => {
    const { computeLayout } = await import('/src/layout.ts');
    const app = window.__sheetreel;
    const c = window.__pageCanvases[1];
    const L = computeLayout({ ...grid, aspect: 640 / 360 });
    const s = c.width / L.pageW;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(L.qr.x * s, L.qr.y * s, L.qr.w * s, L.qr.h * s);
    app.results.length = 0;
    const f = new File([await new Promise((r) => c.toBlob(r, 'image/png'))], 'no-qr.png', { type: 'image/png' });
    app.addScans([f]);
    await app.whenScansDone();
    const r = app.results[0].res;
    return { ok: r.ok, qr: r.qrRead, sheet: r.info?.sheet, frames: r.frames.length };
  }, grid);
  check(noQr.ok && !noQr.qr && noQr.sheet === 1, `sheet with its QR destroyed still identified as sheet 2 via its marker (${JSON.stringify(noQr)})`);

  // 4. Edit & export
  await page.click('.steps button[data-step="edit"]');
  await page.waitForTimeout(300);
  await page.click('.tl[data-i="3"]');
  await page.selectOption('#holdSel', '3');
  await page.fill('#boil', '0.5');
  await page.dispatchEvent('#boil', 'input');
  await page.fill('#grain', '0.3');
  await page.dispatchEvent('#grain', 'input');
  const seqLen = await page.evaluate(() => window.__sheetreel.seqLength());
  check(seqLen === 32, `holding frame 4 for 3 makes 32 output frames (got ${seqLen})`);

  // Stretch to hold: drag frame 6's right edge out by two steps, then back
  const gripDrag = async (i, dx) => {
    await page.locator(`.tl[data-i="${i}"]`).scrollIntoViewIfNeeded();
    await page.hover(`.tl[data-i="${i}"]`);
    const g = await page.locator(`.tl[data-i="${i}"] .tl-grip`).boundingBox();
    await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
    await page.mouse.down();
    await page.mouse.move(g.x + g.width / 2 + dx, g.y + g.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(350);
  };
  const cw = await page.evaluate(() => parseFloat(document.querySelector('.tl[data-i="5"]').style.getPropertyValue('--cw')));
  await gripDrag(5, cw * 0.45 * 2 + 4);
  const stretched = await page.evaluate(() => ({ hold: window.__sheetreel.S.meta.get(5)?.hold, seq: window.__sheetreel.seqLength(), w: document.querySelector('.tl[data-i="5"]').getBoundingClientRect().width }));
  check(stretched.hold === 3 && stretched.seq === 34 && stretched.w > cw * 1.8, `dragging a frame's edge holds it for 3 (${JSON.stringify(stretched)})`);
  await shot('4-stretch');
  await gripDrag(5, -(cw * 0.45 * 2 + 4));
  const unstretched = await page.evaluate(() => ({ hold: window.__sheetreel.S.meta.get(5)?.hold, seq: window.__sheetreel.seqLength() }));
  check(unstretched.hold === 1 && unstretched.seq === 32, `dragging it back releases the hold (${JSON.stringify(unstretched)})`);

  // Flick down to skip, flick again to bring it back
  const flick = async (i) => {
    await page.locator(`.tl[data-i="${i}"]`).scrollIntoViewIfNeeded();
    const b = await page.locator(`.tl[data-i="${i}"]`).boundingBox();
    await page.mouse.move(b.x + b.width * 0.4, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width * 0.4, b.y + b.height / 2 + 70, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(450);
    return page.evaluate((i) => ({ skip: !!window.__sheetreel.S.meta.get(i)?.skip, seq: window.__sheetreel.seqLength() }), i);
  };
  const f1 = await flick(2), f2 = await flick(2);
  check(f1.skip && f1.seq === 31 && !f2.skip && f2.seq === 32, `flicking a frame down skips it, flicking again restores it (${JSON.stringify([f1, f2])})`);

  // Drag on the picture to scrub; tap to play and pause
  const pc = await page.locator('#playerCanvas').boundingBox();
  const before = await page.textContent('#posLabel');
  await page.mouse.move(pc.x + pc.width * 0.3, pc.y + pc.height / 2);
  await page.mouse.down();
  await page.mouse.move(pc.x + pc.width * 0.3 + 150, pc.y + pc.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(600);
  const after = await page.textContent('#posLabel');
  await page.mouse.click(pc.x + pc.width / 2, pc.y + pc.height / 2);
  const playingNow = await page.getAttribute('#playBtn', 'aria-label');
  await page.mouse.click(pc.x + pc.width / 2, pc.y + pc.height / 2);
  const pausedNow = await page.getAttribute('#playBtn', 'aria-label');
  check(before !== after && playingNow === 'Pause' && pausedNow === 'Play', `dragging the picture scrubs (${before} to ${after}) and tapping plays and pauses`);
  await shot('4-edit');
  await page.click('#playBtn');
  await page.waitForTimeout(700);
  await page.click('#playBtn');
  await shot('4-play');

  for (const fmt of ['mp4', 'gif', 'png']) {
    await page.evaluate(() => { window.__blobs = []; });
    await page.selectOption('#format', fmt);
    if (fmt === 'mp4') await page.selectOption('#outWidth', '1280');
    await page.click('#exportBtn');
    const type = { mp4: 'video/mp4', gif: 'image/gif', png: 'application/zip' }[fmt];
    await page.waitForFunction((t) => window.__blobs.some((b) => b.type === t), type, { timeout: 120000 });
    const info = await page.evaluate(async (t) => {
      const b = window.__blobs.find((x) => x.type === t);
      if (t !== 'video/mp4') return { size: b.size };
      const gen = await import('/tests/gen.ts');
      const p = await gen.probe(b);
      const u8 = new Uint8Array(await b.arrayBuffer());
      let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
      return { ...p, b64: btoa(s) };
    }, type);
    if (fmt === 'mp4') {
      writeFileSync(`${OUT}/export.mp4`, Buffer.from(info.b64, 'base64'));
      delete info.b64;
      check(Math.abs(info.dur - 32 / 12) < 0.15 && info.w === 1280 && info.audio, `MP4 export: ${JSON.stringify(info)}`);
    } else check(info.size > 10000, `${fmt.toUpperCase()} export (${(info.size / 1024).toFixed(0)} KB)`);
  }

  // ---- Live camera + phone handoff, with a fake camera stream showing simulated photos of sheets 1 and 2 ----
  const W = 1080, H = 1440;
  const frames = await page.evaluate(async ({ W, H }) => {
    const gen = await import('/tests/gen.ts');
    const desk = document.createElement('canvas'); desk.width = W; desk.height = H;
    const g = desk.getContext('2d'); g.fillStyle = '#2b2118'; g.fillRect(0, 0, W, H);
    const deskBlob = await new Promise((r) => desk.toBlob(r, 'image/jpeg'));
    const out = [await gen.toI420(deskBlob, W, H)];
    for (const k of [0, 1]) {
      const photo = await gen.simulatePhoto(window.__pageCanvases[k], { outW: W, outH: H, quad: [[110, 90], [980, 120], [1010, 1330], [80, 1300]], bend: 4, light: 0.35, noise: 8, blur: 0.6, seed: 40 + k });
      out.push(await gen.toI420(photo, W, H));
    }
    return out;
  }, { W, H });
  const fps = 10;
  const order = [...Array(6).fill(0), ...Array(22).fill(1), ...Array(6).fill(0), ...Array(22).fill(2)];
  const parts = [Buffer.from(`YUV4MPEG2 W${W} H${H} F${fps}:1 Ip A1:1 C420jpeg\n`)];
  const raw = frames.map((b) => Buffer.from(b, 'base64'));
  for (const k of order) parts.push(Buffer.from('FRAME\n'), raw[k]);
  const y4m = join(process.cwd(), OUT, 'fake-camera.y4m');
  writeFileSync(y4m, Buffer.concat(parts));

  const camBrowser = await chromium.launch({ executablePath: findChrome(), args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${y4m}`] });
  try {
    // (a) Live camera on its own, no project on this device: sheets identify themselves by QR
    const ctxB = await camBrowser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true, colorScheme: 'dark', isMobile: true, hasTouch: true });
    const cam = await ctxB.newPage();
    cam.on('pageerror', (e) => errors.push('cam: ' + e));
    await cam.goto(BASE + '/');
    await cam.waitForFunction(() => window.__sheetreel);
    await cam.evaluate(() => window.__sheetreel.go('scan'));
    await cam.click('#liveCamera');
    await cam.waitForSelector('.cam video');
    await cam.waitForTimeout(1200);
    await cam.screenshot({ path: `${OUT}/6-camera.png` });
    await cam.waitForFunction(() => window.__sheetreel.sheetsDone().size >= 2, null, { timeout: 30000 }).catch(() => {});
    const camRes = await cam.evaluate(() => ({ sheets: [...window.__sheetreel.sheetsDone()].sort(), frames: window.__sheetreel.S.scans.size, results: window.__sheetreel.results.map((r) => r.res.ok ? 'ok s' + r.res.info.sheet : r.res.error + ' ' + r.res.markersFound + '/' + r.res.markersExpected) }));
    await cam.screenshot({ path: `${OUT}/6-camera-captured.png` });
    check(camRes.sheets.join() === '0,1' && camRes.frames === 20, `live camera auto-captured sheets 1 and 2 by itself (${JSON.stringify(camRes)})`);
    check(camRes.results.length <= 3, `live camera does not re-capture a sheet it already has (${camRes.results.length} captures)`);
    await ctxB.close();

    // (b) Phone handoff: this desk page pairs, a phone page scans, frames land here
    await page.evaluate(() => { const a = window.__sheetreel; a.S.scans.clear(); a.results.length = 0; });
    await page.click('.steps button[data-step="scan"]');
    await page.waitForSelector('#pairPhone:not(.hidden)');
    await page.click('#pairPhone');
    await page.waitForFunction(() => document.getElementById('pairUrl').textContent.includes('room='));
    const pairUrl = await page.textContent('#pairUrl');
    await shot('7-pair-dialog');
    const code = new URL(pairUrl).searchParams.get('room');
    check(/^[A-Z0-9]{6}$/.test(code) && !/127\.0\.0\.1|localhost/.test(new URL(pairUrl).hostname), `pairing QR points the phone at this computer's network address (${pairUrl})`);
    const ctxP = await camBrowser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true, isMobile: true, hasTouch: true });
    const phone = await ctxP.newPage();
    phone.on('pageerror', (e) => errors.push('phone: ' + e));
    await phone.goto(`${BASE}/?room=${code}`);
    await phone.waitForFunction(() => document.getElementById('remoteStatus').textContent.includes('Connected'), null, { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById('pairStatus').classList.contains('ok'), null, { timeout: 10000 });
    check(true, 'desk and phone see each other through the local relay');
    await phone.screenshot({ path: `${OUT}/8-phone-remote.png` });
    await phone.click('#remoteCamera');
    await phone.waitForFunction(() => document.querySelectorAll('.cam-chip.ok').length >= 2, null, { timeout: 40000 }).catch(() => {});
    await phone.screenshot({ path: `${OUT}/8-phone-camera.png` });
    const desk = await page.evaluate(() => ({ sheets: [...window.__sheetreel.sheetsDone()].sort(), frames: window.__sheetreel.S.scans.size, phone: window.__sheetreel.results.filter((r) => r.name === 'From your phone' && r.res.ok).length }));
    const phoneChips = await phone.$$eval('.cam-chip.ok', (els) => els.map((e) => e.textContent));
    check(desk.sheets.join() === '0,1' && desk.frames === 20 && desk.phone >= 2, `photos taken on the phone were processed on the desk (${JSON.stringify(desk)})`);
    check(phoneChips.length >= 2, `the phone got the results back (${phoneChips.join(' | ')})`);
    await shot('7-scan-after-phone');
    await ctxP.close();
  } finally {
    await camBrowser.close();
  }

  // Restore all scans for the persistence check
  await page.evaluate(async () => { const a = window.__sheetreel; a.addScans(window.__phoneFiles); await a.whenScansDone(); });

  // Persistence: reload restores clip, selection and scans
  await page.waitForTimeout(1500);
  await page.reload();
  await page.waitForFunction(() => window.__sheetreel && window.__sheetreel.S.scans.size > 0 && window.__sheetreel.S.pulled.filter(Boolean).length === 30, null, { timeout: 30000 }).catch(() => {});
  const restored = await page.evaluate(() => ({ scans: window.__sheetreel.S.scans.size, pulled: window.__sheetreel.S.pulled.filter(Boolean).length, hold: window.__sheetreel.S.meta.get(3)?.hold }));
  check(restored.scans === 30 && restored.pulled === 30 && restored.hold === 3, `reload restores the project (${JSON.stringify(restored)})`);

  // Mobile layout: bottom tab bar, nothing wider than the screen on any step
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = [];
  for (const step of ['clip', 'print', 'scan', 'edit']) {
    await page.click(`.steps button[data-step="${step}"]`);
    await page.evaluate(() => window.__sheetreel.settle());
    await page.waitForTimeout(500);
    await shot(`5-mobile-${step}`);
    const m = await page.evaluate(() => {
      const bar = document.querySelector('.steps').getBoundingClientRect();
      const wide = [...document.querySelectorAll('.step.active *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && r.right > innerWidth + 1 && !el.closest('.timeline, .frame-strip, .strip, .trim-track, .cam'); }).slice(0, 3).map((el) => el.className || el.tagName);
      return { scrollW: document.documentElement.scrollWidth, barBottom: Math.round(innerHeight - bar.bottom), wide };
    });
    if (m.scrollW > 391 || m.barBottom > 40 || m.wide.length) overflow.push({ step, ...m });
  }
  check(overflow.length === 0, `phone: bottom tab bar and nothing wider than the screen on any step${overflow.length ? ' ' + JSON.stringify(overflow) : ''}`);
} catch (e) {
  failures++;
  console.error('ERROR', e);
  await shot('error').catch(() => {});
}

const realErrors = errors.filter((e) => !/favicon|DevTools/.test(e));
check(realErrors.length === 0, `no console errors${realErrors.length ? ': ' + realErrors.slice(0, 5).join(' | ') : ''}`);
console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
await browser.close();
await server.close();
process.exit(failures ? 1 : 0);
