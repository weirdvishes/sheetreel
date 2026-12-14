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
await server.listen();
const browser = await chromium.launch({ executablePath: findChrome(), args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 });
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
  await page.goto('http://127.0.0.1:5199/');
  await page.waitForFunction(() => window.__sheetreel);
  await shot('0-empty');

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
  await shot('1-clip');

  // Drop every 10th frame via the UI to exercise selection
  await page.click('.thumb[data-i="29"]');
  const afterDrop = await page.evaluate(() => window.__sheetreel.total());
  check(afterDrop === 29, `clicking a frame drops it (${afterDrop} kept)`);
  await page.click('.thumb[data-i="29"]');

  // 2. Print
  await page.click('.steps button[data-step="print"]');
  await page.waitForTimeout(400);
  await page.click('.chip[data-look="faded"]');
  await page.waitForTimeout(300);
  await shot('2-print-faded');
  await page.click('.chip[data-look="lines"]');
  await page.waitForTimeout(300);
  await shot('2-print-lines');
  await page.click('.chip[data-look="color"]');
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
  await shot('4-edit');
  await page.click('#playBtn');
  await page.waitForTimeout(700);
  await page.click('#playBtn');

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

  // Persistence: reload restores clip, selection and scans
  await page.waitForTimeout(800);
  await page.reload();
  await page.waitForFunction(() => window.__sheetreel && window.__sheetreel.S.scans.size > 0 && window.__sheetreel.S.pulled.filter(Boolean).length === 30, null, { timeout: 30000 }).catch(() => {});
  const restored = await page.evaluate(() => ({ scans: window.__sheetreel.S.scans.size, pulled: window.__sheetreel.S.pulled.filter(Boolean).length, hold: window.__sheetreel.S.meta.get(3)?.hold }));
  check(restored.scans === 30 && restored.pulled === 30 && restored.hold === 3, `reload restores the project (${JSON.stringify(restored)})`);

  // Mobile layout
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('.steps button[data-step="scan"]');
  await page.waitForTimeout(300);
  await shot('5-mobile-scan');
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
