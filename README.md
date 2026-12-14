# sheetreel

Video → printable contact sheets → paint, draw, collage by hand → scan or photograph → animation again.
Runs entirely in the browser; nothing is uploaded. No watermark, no account.

## Run it

```sh
npm install
npm run dev        # opens on http://localhost:5173 and prints a Network URL for your phone
```

`npm run build` makes a static site in `dist/` that can be hosted anywhere.

## The loop

1. **Clip**: drop a video, set in/out points, choose frames per second (4–24 fps or every source frame), pull frames, click to drop any you don't want (shift-click for ranges, or keep every 2nd/3rd).
2. **Print**: A4 / Letter / A3, portrait or landscape, auto or manual grid. Print looks: colour, mono, faded (to paint over), trace lines (edges for drawing), poster (3 tones), blank. Download the PDF and print at 100% / actual size.
3. **Scan**: flatbed images or PDFs, or phone photos (the *Take a photo* button opens the camera on a phone). Pages can arrive in any order, rotated, upside down, at an angle or bent. Paper colour and uneven light are evened out per frame.
4. **Edit & export**: fps, loop / ping-pong, reverse, per-frame hold and skip, trim edges, boil/jitter, mix the original frame back in (multiply, screen, overlay…), brightness / contrast / saturation / grain, "hold to see the original". Export MP4 (H.264 + original audio), GIF, or a zip of PNG frames.

Projects are saved in the browser (IndexedDB) and come back after a reload. **New** clears them.

### Scanning on your phone
Every sheet carries a QR code with its project id, sheet number and layout. So the scan step works on any device even without the original clip. Open the Network URL from `npm run dev` on your phone (same Wi-Fi), go to **Scan**, and photograph each sheet. Without the clip you can still export; "mix in original" and audio need the clip.

Tips: keep the black squares clean and visible, lay the sheet flat on a darker surface, avoid strong glare.

## How it finds frames
Each sheet has an ArUco marker (ARUCO_MIP_36h12) at every grid intersection, plus a sheet-number marker and a QR code. A homography is fitted from every marker corner (outliers dropped). Each frame then gets its own local fit from its four surrounding markers, so curled or bent paper still lines up. Frames are resampled bilinearly and white-balanced from the paper in the surrounding gutter. If the QR is unreadable, the sheet marker plus the loaded project identify the sheet.

## Tests
`npm test` runs an end-to-end check in headless Chromium. It builds a synthetic clip, prints the real PDF, then scans it twice:
- as a clean 200 dpi flatbed, with pages shuffled;
- as simulated phone photos: painted over, keystoned, one upside down, bent, unevenly lit, noisy and blurred.

It checks that every frame comes back in order and aligned, that a sheet with its QR destroyed is still identified, and that MP4/GIF/ZIP export and restore-after-reload work. Screenshots and outputs go to `test-output/`.

## Built on
- [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0): frame-accurate decoding, MP4 encoding with audio
- [js-aruco2](https://github.com/damianofalcioni/js-aruco2) (MIT, vendored in `src/vendor/aruco`): marker detection
- [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT): sheets PDF · [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0): reading scanned PDFs
- [qrcode](https://github.com/soldair/node-qrcode) / [jsQR](https://github.com/cozmo/jsQR): sheet identity
- [gifenc](https://github.com/mattdesl/gifenc), [fflate](https://github.com/101arrowz/fflate): GIF and zip export

Prior art that shaped the design: Golan Levin's [Plottimation](https://github.com/golanlevin/plottimation), which aligns frames using marks between them, the idea behind the per-frame local alignment here.
