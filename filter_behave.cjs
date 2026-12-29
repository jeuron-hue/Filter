#!/usr/bin/env node
// filter_behave.cjs: behavioural tests in real Chromium (Playwright).
//
// The File System Access API, canvas, IndexedDB, wasm and service workers only
// behave properly in a real browser, so this suite serves the repo on localhost
// and drives the app.
//
// The fake folder tree: in place of the real folder picker, each test builds a
// DCIM/Camera folder in Chromium's private origin file system (OPFS). Its
// handles are real FileSystemDirectoryHandles, so the copy and the read back go
// through the browser's own file code. Wrappers on top of it plant faults: a
// disk that changes a byte, a short write, a write that fails part way, a
// listing that stalls. Every picture is synthetic (coloured shapes, a page of
// text, screen-sized PNGs, planted camera data and previews, short WebM clips
// recorded in the page from a canvas); no real photo or video is used. The
// models are swapped for a stand-in that answers by file name, so where each
// photo lands can be checked exactly; a clip's frames are told apart by their
// colour (each clip is three flat thirds, so the frames at 10 %, 50 % and 90 %
// fall one in each). By example (F2), the stand-in embedder turns each picture
// into its colour, so the closest folder is plain arithmetic. Three tests run
// the real models.
//
// Run:            node filter_behave.cjs
// Core only:      FILTER_ONLY=core node filter_behave.cjs   (used by filter_mutate.sh)
// Other page:     FILTER_HTML=/path/to/mutant.html node filter_behave.cjs
// Filter by name: FILTER_GREP=copy node filter_behave.cjs

'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const os = require('os');

const ROOT = __dirname;
const PAGE_FILE = process.env.FILTER_HTML ? path.resolve(process.env.FILTER_HTML) : path.join(ROOT, 'filter.html');
const ONLY_CORE = process.env.FILTER_ONLY === 'core';
const GREP = process.env.FILTER_GREP ? new RegExp(process.env.FILTER_GREP, 'i') : null;

function loadPlaywright() {
  try { return require('playwright'); } catch (e) { /* fall through */ }
  const { execSync } = require('child_process');
  const globalRoot = execSync('npm root -g').toString().trim();
  return require(path.join(globalRoot, 'playwright'));
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const VERSION = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8').match(/const CACHE_VERSION = '([^']+)'/)[1];

/* ---------- Static server ---------- */

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain', '.wasm': 'application/wasm', '.tflite': 'application/octet-stream', '.json': 'application/json', '.onnx': 'application/octet-stream' };
function startServer() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split('?')[0]);
      if (p.endsWith('/')) p += 'index.html';
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
      const file = p === '/filter.html' ? PAGE_FILE : path.join(ROOT, p);
      if (!file.startsWith(ROOT) && file !== PAGE_FILE) { res.writeHead(403); res.end(); return; }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(fs.readFileSync(file));
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

/* ---------- Harness ---------- */

const tests = [];
const test = (name, fn, opts = {}) => tests.push({ name, fn, ...opts });
class Skip extends Error {}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(got, want, msg) { assert(JSON.stringify(got) === JSON.stringify(want), msg + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); }

let pw, browser, BASE;
const foreignRequests = [];

// Runs in the page before the app. __fx builds and inspects the fake folder
// tree; showDirectoryPicker hands the app whatever folder the test chose.
function pageFixtures() {
  const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
  const bytesOf = async (d) => (d instanceof Blob ? new Uint8Array(await d.arrayBuffer()) : new Uint8Array(d.buffer ? d.buffer.slice(d.byteOffset || 0, (d.byteOffset || 0) + d.byteLength) : d));
  window.__fx = {
    async dir(p) {
      let d = await navigator.storage.getDirectory();
      for (const part of p.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create: true });
      return d;
    },
    async put(dir, name, data) {
      const h = await dir.getFileHandle(name, { create: true });
      if (data === undefined) return h;            // an empty file is enough when only the name matters
      const w = await h.createWritable();
      await w.write(data);
      await w.close();
      return h;
    },
    async sha(blob) { return hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())); },
    async shaOf(dir, name) { return this.sha(await (await dir.getFileHandle(name)).getFile()); },
    async has(dir, name) { try { await dir.getFileHandle(name); return true; } catch (e) { return false; } },
    // Every file and folder below dir, with each file's SHA-256.
    async tree(dir, prefix = '') {
      const out = {};
      for await (const h of dir.values()) {
        const p = prefix + h.name;
        if (h.kind === 'directory') { out[p + '/'] = 'dir'; Object.assign(out, await this.tree(h, p + '/')); }
        else out[p] = await this.sha(await h.getFile());
      }
      return Object.fromEntries(Object.entries(out).sort());
    },
    noise(n, seed = 1) {
      const b = new Uint8Array(n); let x = seed >>> 0 || 1;
      for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 255; }
      return b;
    },
    // A picture of a coloured shape on a plain ground, or one flat colour.
    async picture(i, { w = 320, h = 240, type = 'image/jpeg', flat = null } = {}) {
      const c = new OffscreenCanvas(w, h);
      const x = c.getContext('2d');
      x.fillStyle = flat || ['#2d6a4f', '#1d3557', '#e9c46a', '#8d99ae', '#bc4749', '#6d597a', '#264653', '#f4a261'][i % 8];
      x.fillRect(0, 0, w, h);
      if (!flat) {
        x.fillStyle = ['#ffffff', '#e63946', '#000000', '#ffb703'][i % 4];
        x.beginPath(); x.arc(w * 0.3, h * 0.5, h * 0.25, 0, 7); x.fill();
        x.fillRect(w * 0.6, h * 0.2, w * 0.25, h * 0.3);
      }
      return c.convertToBlob({ type, quality: 0.9 });
    },
    // A short WebM clip recorded from a canvas: one third per segment, each a flat
    // colour or { pattern, hue, seed } (a drawn pattern), with a small square moving across. Recording runs in real
    // time, so the Node side keeps each clip it has made (clipBytes) for later tests.
    async clip(segments, { w = 320, h = 240, ms = 1200 } = {}) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const x = c.getContext('2d');
      const looks = [];
      for (const sg of segments) looks.push(typeof sg === 'string' ? sg : await createImageBitmap(await this.pattern(sg.pattern, sg.hue, sg.seed)));
      const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm;codecs=vp8' });
      const parts = [];
      rec.ondataavailable = (e) => parts.push(e.data);
      const t0 = performance.now();
      rec.start();
      await new Promise((done) => {
        const draw = () => {
          const t = performance.now() - t0, k = Math.min(looks.length - 1, Math.floor(t / (ms / looks.length)));
          if (typeof looks[k] === 'string') { x.fillStyle = looks[k]; x.fillRect(0, 0, w, h); } else x.drawImage(looks[k], 0, 0, w, h);
          // A small darker square moving across: like a camera's noise, no two frames of a
          // clip are the very same picture, while each frame keeps its colour.
          x.fillStyle = 'rgba(0,0,0,0.3)'; x.fillRect(Math.round((w - 12) * t / ms), h - 16, 12, 12);
          if (t < ms) requestAnimationFrame(draw); else done();
        };
        draw();
      });
      await new Promise((done) => { rec.onstop = done; rec.stop(); });
      return new Uint8Array(await new Blob(parts).arrayBuffer());
    },
    b64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); },
    unb64(s) { return Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0)); },
    // A page of black text on white.
    async textPage(w = 600, h = 800) {
      const c = new OffscreenCanvas(w, h);
      const x = c.getContext('2d');
      x.fillStyle = '#ffffff'; x.fillRect(0, 0, w, h);
      x.fillStyle = '#111111'; x.font = '22px sans-serif';
      for (let y = 50; y < h - 30; y += 34) x.fillText('Receipt 29/10/26 item 4.50 total 12.80 paid card', 30, y);
      return c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    },
    // Plant camera data (EXIF) straight after the start of a JPEG: make, model,
    // orientation, and optionally a preview picture in IFD1. le: Intel byte order.
    async withExif(jpeg, { make = 'Google', model = 'Pixel 9 Pro XL', orientation = 1, thumb = null, le = false } = {}) {
      const main = new Uint8Array(await jpeg.arrayBuffer());
      const tb = thumb ? new Uint8Array(await thumb.arrayBuffer()) : null;
      const enc = new TextEncoder();
      const mk = enc.encode(make + '\0'), md = enc.encode(model + '\0');
      const ifd0 = 8, n0 = 3, strAt = ifd0 + 2 + n0 * 12 + 4;
      const mkAt = strAt, mdAt = mkAt + (mk.length > 4 ? mk.length : 0);
      let ifd1 = mdAt + (md.length > 4 ? md.length : 0); ifd1 += ifd1 & 1;
      const thAt = ifd1 + (tb ? 2 + 2 * 12 + 4 : 0);
      const t = new Uint8Array(thAt + (tb ? tb.length : 0));
      const dv = new DataView(t.buffer);
      t[0] = t[1] = le ? 0x49 : 0x4D; dv.setUint16(2, 42, le); dv.setUint32(4, ifd0, le);
      const head = (at, tag, type, count) => { dv.setUint16(at, tag, le); dv.setUint16(at + 2, type, le); dv.setUint32(at + 4, count, le); };
      const str = (at, tag, bytes, where) => { head(at, tag, 2, bytes.length); if (bytes.length <= 4) t.set(bytes, at + 8); else { dv.setUint32(at + 8, where, le); t.set(bytes, where); } };
      dv.setUint16(ifd0, n0, le);
      str(ifd0 + 2, 0x010F, mk, mkAt);
      str(ifd0 + 14, 0x0110, md, mdAt);
      head(ifd0 + 26, 0x0112, 3, 1); dv.setUint16(ifd0 + 34, orientation, le);
      dv.setUint32(ifd0 + 2 + n0 * 12, tb ? ifd1 : 0, le);
      if (tb) {
        dv.setUint16(ifd1, 2, le);
        head(ifd1 + 2, 0x0201, 4, 1); dv.setUint32(ifd1 + 10, thAt, le);
        head(ifd1 + 14, 0x0202, 4, 1); dv.setUint32(ifd1 + 22, tb.length, le);
        dv.setUint32(ifd1 + 26, 0, le);
        t.set(tb, thAt);
      }
      const payload = new Uint8Array(6 + t.length);
      payload.set([0x45, 0x78, 0x69, 0x66, 0, 0]); payload.set(t, 6);
      const seg = new Uint8Array(4 + payload.length);
      seg[0] = 0xFF; seg[1] = 0xE1; seg[2] = (payload.length + 2) >> 8; seg[3] = (payload.length + 2) & 255; seg.set(payload, 4);
      const out = new Uint8Array(main.length + seg.length);
      out.set(main.subarray(0, 2)); out.set(seg, 2); out.set(main.subarray(2), 2 + seg.length);
      return new Blob([out], { type: 'image/jpeg' });
    },
    // The standard fake camera folder. Photo names carry dates, newest first;
    // what the stand-in models "see" in each is in __answers.
    async camera(clips) {
      const cam = await this.dir('DCIM/Camera');
      const A = window.__answers = {};
      const photo = async (name, i, answer, opts = {}) => {
        const pic = opts.blob || await this.picture(i);
        await this.put(cam, name, await this.withExif(pic));
        A[name] = answer;
      };
      // Like Gary's classroom photos (30/10/26): small people, faces turned away, a room of tables.
      // On the small preview one person is barely seen; the closer look finds three.
      await photo('PXL_20261029_101000000.jpg', 0, { labels: [{ index: 762, name: 'restaurant', score: 0.5 }],
        objects: [{ name: 'person', score: 0.45, w: 0.1, h: 0.2 }],
        // the closer look finds three, one of them twice (in two overlapping parts)
        closer: { objects: [0.1, 0.4, 0.7].map((x) => ({ name: 'person', score: 0.7, w: 0.15, h: 0.3, x, y: 0.5 }))
          .concat([{ name: 'person', score: 0.65, x: 0.11, y: 0.51, w: 0.14, h: 0.28 }]) } });
      await photo('PXL_20261029_100900000.jpg', 1, { labels: [{ index: 207, name: 'golden retriever', score: 0.4 }, { index: 208, name: 'Labrador retriever', score: 0.2 }] });
      await photo('PXL_20261029_100800000.jpg', 2, { labels: [{ index: 963, name: 'pizza', score: 0.7 }] });
      await photo('PXL_20261029_100700000.jpg', 3, { labels: [{ index: 978, name: 'seashore', score: 0.3 }, { index: 975, name: 'lakeside', score: 0.1 }] });
      await photo('PXL_20261029_100600000.jpg', 4, {}, { blob: await this.textPage() });
      // Like Gary's hand close-up (30/10/26): a false face, seen only in a quarter of the photo.
      // Its closer look "sees" a pizza: the closer look decides people only (third run, 30/10/26).
      // Like the hand with a bottle (fourth run): a "person" filling the frame, and pieces
      // of the hand called people in three of the closer look's parts.
      await photo('PXL_20261029_100500000.jpg', 5, { labels: [{ index: 600, name: 'hook', score: 0.12 }], faces: [{ w: 0.3, h: 0.35, score: 0.8, tile: true }],
        objects: [{ name: 'person', score: 0.89, x: 0.02, y: 0, w: 0.95, h: 0.98 }],
        closer: { objects: [{ name: 'pizza', score: 0.8, x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
          { name: 'person', score: 0.84, x: 0, y: 0, w: 0.4, h: 0.45 }, { name: 'person', score: 0.8, x: 0.55, y: 0, w: 0.4, h: 0.45 },
          { name: 'person', score: 0.75, x: 0.3, y: 0.55, w: 0.4, h: 0.45 }] } });
      await this.put(cam, 'Screenshot_20261029-100400.png', await this.picture(6, { w: 540, h: 1200, type: 'image/png' }));
      await this.put(cam, 'IMG_20261029_100300.png', await this.picture(7, { w: 1344, h: 2992, type: 'image/png' }));
      // Like Gary's suit photos (fifth run, 30/10/26): no face, a "person" filling the frame, and a suit seen.
      await photo('PXL_20261029_100200000.jpg', 6, { objects: [{ name: 'person', score: 0.94, x: 0.03, y: 0, w: 0.94, h: 1 }],
        labels: [{ index: 834, name: 'suit', score: 0.6 }, { index: 906, name: 'Windsor tie', score: 0.1 }] });
      await photo('PXL_20250101_120000000.jpg', 7, { objects: [{ name: 'cat', score: 0.8, w: 0.5, h: 0.4 }], labels: [{ index: 600, name: 'hook', score: 0.2 }] });
      // Videos, older than the photos above (so tests taking the newest few get photos)
      // and newer than the cat. The stand-in sees a face in red frames, a dog in blue
      // ones and nothing in green: red, red, blue is people (two frames of three);
      // red, green, blue disagree and stays in other; noise named .mp4 cannot be played.
      await this.put(cam, 'PXL_20261029_095200000.webm', this.unb64(clips.rrb));
      await this.put(cam, 'PXL_20261029_095100000.webm', this.unb64(clips.rgb));
      await this.put(cam, 'PXL_20261029_095000000.mp4', this.noise(3000, 7));
      A['PXL_20261029_095200000.webm'] = A['PXL_20261029_095100000.webm'] = { frames: this.FRAMES };
      await this.put(cam, '.trashed-1767225600-PXL_20261001_090000000.jpg', await this.picture(9));
      await this.put(cam, 'notes.txt', new TextEncoder().encode('not a photo'));
      return cam;
    },
    // By example (F2): the camera folder with Gary's example folders in
    // filter-examples/, each a few pictures of one flat colour. The stand-in
    // embedder (colourVec) turns a picture into its average colour less its grey
    // level, so how close two pictures are is plain arithmetic on their colours:
    // two reds point the same way (1.00), red and green apart (-0.50), and
    // magenta lies exactly between red and blue (0.50 to each).
    async exampleCamera() {
      const cam = await this.dir('DCIM/Camera');
      const ex = await this.dir('DCIM/Camera/filter-examples');
      const A = window.__answers = {};
      const flat = (colour) => this.picture(0, { flat: colour });
      const folder = async (name, colours) => {
        const d = await ex.getDirectoryHandle(name, { create: true });
        for (const [i, c] of colours.entries()) await this.put(d, name.replace(/\W/g, '') + '_' + (i + 1) + '.jpg', await flat(c));
        return d;
      };
      const red = await folder('red', ['#ff0000', '#e00000', '#c00000']);
      await folder('green', ['#00ff00', '#00d000']);                       // only 2: still used, flagged
      await folder('blue sky', ['#0000ff', '#0000e0', '#0000c0']);        // a name with a space
      await folder('Unsure', ['#ff0000']);                                 // filter's own name: not used
      await ex.getDirectoryHandle('empty', { create: true });              // no photos: not used
      await this.put(ex, 'stray.jpg', await flat('#ff0000'));              // a loose file: ignored
      const photo = async (name, colour, answer) => {
        await this.put(cam, name, await this.withExif(await flat(colour)));
        if (answer) A[name] = answer;
      };
      await photo('PXL_20261030_100600000.jpg', '#c83030');                // a red
      await photo('PXL_20261030_100500000.jpg', '#30c830');                // a green
      await photo('PXL_20261030_100400000.jpg', '#3030c8');                // a blue
      await photo('PXL_20261030_100300000.jpg', '#ff00ff');                // magenta: torn between red and blue
      await photo('PXL_20261030_100200000.jpg', '#808080', { vec: [1, 1, 1] });   // no colour at all: like nothing
      // A camera photo that is itself an example (Gary copied it into red/).
      const same = await this.withExif(await flat('#d01010'));
      await this.put(cam, 'PXL_20261030_100100000.jpg', same);
      await this.put(red, 'PXL_20261030_100100000.jpg', same);
      return cam;
    },
    // What the stand-in sees in a clip's frames, by the frame's colour.
    FRAMES: { red: { faces: [{ w: 0.3, h: 0.3, score: 0.9 }] }, blue: { objects: [{ name: 'dog', score: 0.8, w: 0.5, h: 0.5 }] }, green: {} },
    // The colour a picture is mostly: red, green, blue, or grey when it has none.
    colourName(bmp) {
      const v = this.colourVec(bmp), k = v.indexOf(Math.max(...v));
      return v[k] > 20 ? ['red', 'green', 'blue'][k] : 'grey';
    },
    // A picture's average colour less its grey level: the stand-in embedder.
    colourVec(bmp) {
      const c = new OffscreenCanvas(16, 16), x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(bmp, 0, 0, 16, 16);
      const d = x.getImageData(0, 0, 16, 16).data, m = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) m[k] += d[i + k] / 256;
      const g = (m[0] + m[1] + m[2]) / 3;
      return m.map((v) => v - g);
    },
    // A drawn pattern for the real embedder: stripes, checks, rings or dots in one hue.
    async pattern(kind, hue, seed) {
      const c = new OffscreenCanvas(512, 384), x = c.getContext('2d');
      let s = seed; const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
      x.fillStyle = 'hsl(' + hue + ',40%,85%)'; x.fillRect(0, 0, 512, 384);
      x.fillStyle = x.strokeStyle = 'hsl(' + hue + ',70%,40%)';
      if (kind === 'stripes') { const w = 18 + rnd() * 10; for (let y = 0; y < 384; y += 2 * w) x.fillRect(0, y, 512, w); }
      if (kind === 'checks') { const w = 30 + rnd() * 20; for (let y = 0; y < 384; y += w) for (let i = 0; i < 512; i += w) if (((y + i) / w) % 2 < 1) x.fillRect(i, y, w, w); }
      if (kind === 'rings') { const cx = 200 + rnd() * 100, cy = 150 + rnd() * 80; x.lineWidth = 14; for (let r = 20; r < 400; r += 40) { x.beginPath(); x.arc(cx, cy, r, 0, 7); x.stroke(); } }
      if (kind === 'dots') { for (let i = 0; i < 60; i++) { x.beginPath(); x.arc(rnd() * 512, rnd() * 384, 8 + rnd() * 10, 0, 7); x.fill(); } }
      return c.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    },
    // A big folder of empty files: photos, videos, hidden and other in the given numbers.
    async big(p, n) {
      const d = await this.dir(p);
      const jobs = [];
      for (let i = 0; i < n.photo; i++) jobs.push(this.put(d, 'IMG_' + i + '.jpg'));
      for (let i = 0; i < n.video; i++) jobs.push(this.put(d, 'VID_' + i + '.mp4'));
      for (let i = 0; i < n.hidden; i++) jobs.push(this.put(d, '.trashed-' + i + '.jpg'));
      for (let i = 0; i < n.other; i++) jobs.push(this.put(d, 'note_' + i + '.txt'));
      for (let i = 0; i < (n.folder || 0); i++) jobs.push(d.getDirectoryHandle('sub_' + i, { create: true }));
      await Promise.all(jobs);
      return d;
    },
    // A folder handle with a fault planted. ops records every call, labelled.
    // sub: faults for subfolders by name, e.g. { pets: 'flip' }. 'keepOriginals'
    // on a folder: its files say they are deleted but stay (handle.remove and
    // removeEntry do nothing), for the check that originals are gone.
    wrap(dir, fault, ops = [], label = dir.name, sub = {}) {
      const wrapFile = (fh, name) => ({
        kind: 'file', name: fh.name,
        async getFile() { ops.push(label + ' getFile ' + name); return fh.getFile(); },
        async createWritable(o) {
          ops.push(label + ' createWritable ' + name);
          if (fault === 'throwWrite') throw new DOMException('disk full', 'QuotaExceededError');
          const w = await fh.createWritable(o);
          if (fault !== 'flip' && fault !== 'truncate' && fault !== 'failMidWrite') return w;
          return {
            async write(d) {
              const b = await bytesOf(d);
              if (fault === 'failMidWrite') { await w.write(b.subarray(0, 1000)); throw new DOMException('card removed', 'NotReadableError'); }
              if (fault === 'flip') b[7] ^= 1;
              return w.write(fault === 'truncate' ? b.subarray(0, b.length - 100) : b);
            },
            close: () => w.close(),
            abort: () => { ops.push(label + ' abort ' + name); return w.abort(); },
          };
        },
      });
      const self = this;
      const keep = (h) => (h.kind !== 'file' ? h : { kind: 'file', name: h.name, getFile: () => h.getFile(),
        async remove() { ops.push(label + ' remove (kept) ' + h.name); } });
      return {
        kind: 'directory', name: dir.name,
        async getFileHandle(n, o) { ops.push(label + ' getFileHandle ' + n + (o && o.create ? ' create' : '')); return wrapFile(await dir.getFileHandle(n, o), n); },
        async removeEntry(n, o) { ops.push(label + ' removeEntry ' + n); if (fault !== 'keepOriginals') return dir.removeEntry(n, o); },
        async getDirectoryHandle(n, o) {
          const d = await dir.getDirectoryHandle(n, o);
          return sub[n] ? self.wrap(d, sub[n], ops, n) : d;
        },
        values() {
          const it = dir.values();
          if (fault === 'keepOriginals') return { async next() { const r = await it.next(); return r.done ? r : { done: false, value: keep(r.value) }; }, [Symbol.asyncIterator]() { return this; } };
          if (!fault || !fault.startsWith('stallAfter')) return it;
          const k = +fault.slice(10); let i = 0;
          return { next() { return i++ >= k ? new Promise(() => {}) : it.next(); }, [Symbol.asyncIterator]() { return this; } };
        },
        async queryPermission() { return 'granted'; },
      };
    },
    // The pixels of an image at a blob: address (a review thumbnail), through
    // an <img>, as the page's CSP allows images from blob: but not fetch.
    async look(url) {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      const x = c.getContext('2d'); x.drawImage(img, 0, 0);
      return { w: img.naturalWidth, h: img.naturalHeight, centre: Array.from(x.getImageData(img.naturalWidth >> 1, img.naturalHeight >> 1, 1, 1).data) };
    },
  };
  // The stand-in models: the answer planted for the file's name; for a clip, the
  // answer for the colour of the frame being looked at.
  window.__standIn = (e, bmp) => {
    const a = (window.__answers || {})[e.name] || {};
    return a.frames ? a.frames[window.__fx.colourName(bmp)] || {} : a;
  };
  window.showDirectoryPicker = async () => {
    if (!window.__pick) throw new DOMException('The user aborted a request.', 'AbortError');
    return window.__pick;
  };
  // Test switches that must hold from the first line of the app, kept across reloads.
  if (localStorage.getItem('__noPicker')) delete window.showDirectoryPicker;
  if (localStorage.getItem('__askOnReopen') && window.FileSystemHandle) {
    FileSystemHandle.prototype.queryPermission = async () => 'prompt';
    FileSystemHandle.prototype.requestPermission = async () => 'granted';
  }
}

// persistent: a throwaway on-disk profile instead of the usual incognito-style
// context. Chromium's off-the-record mode crashes the whole browser when a
// stored folder handle is read back from IndexedDB (seen with Playwright 1.63,
// 29/10/26); a normal profile, like the one on the phone, does not. Tests that
// reopen the app after picking a folder need it.
async function newApp({ sw = false, persistent = false, models = 'stand-in', clipboard = false, colorScheme = 'light' } = {}) {
  const opts = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, hasTouch: true, serviceWorkers: sw ? 'allow' : 'block', colorScheme };
  let ctx;
  if (persistent) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filter-profile-'));
    ctx = await pw.chromium.launchPersistentContext(dir, opts);
    const close = ctx.close.bind(ctx);
    ctx.close = async () => { await close(); fs.rmSync(dir, { recursive: true, force: true }); };
  } else ctx = await browser.newContext(opts);
  if (clipboard) await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  ctx.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol === 'blob:' || u.protocol === 'data:') return;
    if (u.origin !== BASE) foreignRequests.push(r.url());
  });
  await ctx.addInitScript(pageFixtures);
  const page = ctx.pages()[0] || await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  page.models = models;
  await page.goto(BASE + '/filter.html');
  await ready(page);
  return { ctx, page };
}

// Wait for the app to start; swap in the stand-in models unless the test wants the real ones.
const ready = async (page) => {
  await page.evaluate(() => window.filterReady);
  if (page.models === 'stand-in') await page.evaluate(() => { window.filter.recog.override = window.__standIn; });
};
const idle = (page) => page.waitForFunction(() => window.filter && !window.filter.state.busy, null, { timeout: 120000 });
async function run(page, button) { await page.click(button); await idle(page); }
const screen = (page) => page.evaluate(() => window.filter.state.screen);
const rowsOf = (page, sel) => page.evaluate((sel) => Object.fromEntries([...document.querySelectorAll(sel + ' .r')].map((r) => [r.children[0].textContent, r.children[1].textContent])), sel);
const text = (page, sel) => page.evaluate((sel) => document.querySelector(sel).textContent, sel);
// The plan as { category: [names] }.
const plan = (page) => page.evaluate(() => {
  const out = {};
  for (const p of window.filter.state.plan) (out[p.category] = out[p.category] || []).push(p.name);
  return out;
});
// Clips are recorded in real time, so each is made once per suite run and kept
// here as base64, keyed by its segments; later pages get the same bytes.
const clipCache = new Map();
async function clipBytes(page, segments, opts = {}) {
  const key = JSON.stringify([segments, opts]);
  if (!clipCache.has(key)) clipCache.set(key, await page.evaluate(async ([sg, o]) => window.__fx.b64(await window.__fx.clip(sg, o)), [segments, opts]));
  return clipCache.get(key);
}
const RED = '#ff0000', GREEN = '#00ff00', BLUE = '#0000ff';
// Seed the standard camera folder and pick it. sub: faults for filter's subfolders.
async function openCamera(page, sub = null, fault = null) {
  const clips = { rrb: await clipBytes(page, [RED, RED, BLUE]), rgb: await clipBytes(page, [RED, GREEN, BLUE]) };
  await page.evaluate(async ([sub, clips, fault]) => {
    const cam = await window.__fx.camera(clips);
    window.__pick = sub || fault ? window.__fx.wrap(cam, fault, window.__ops = [], cam.name, sub || {}) : cam;
  }, [sub, clips, fault]);
  await run(page, '#btn-pick');
}
async function sort(page, n) {
  if (n) await page.fill('#newest', String(n));
  await run(page, '#btn-sort');
}
const camTree = (page) => page.evaluate(async () => window.__fx.tree(await window.__fx.dir('DCIM/Camera')));
const onlyRoot = (tree) => Object.fromEntries(Object.entries(tree).filter(([k]) => !k.includes('/')));
// The files (not the folder entry itself) directly inside a subfolder, as names.
const filesIn = (tree, dir) => Object.keys(tree).filter((k) => k.startsWith(dir + '/') && k !== dir + '/').map((k) => k.slice(dir.length + 1)).sort();
const readLog = (page, name) => page.evaluate(async (n) => JSON.parse(await (await (await (await window.__fx.dir('DCIM/Camera/filter-logs')).getFileHandle(n)).getFile()).text()), name);

const EXPECTED_PLAN = {
  people: ['PXL_20261029_101000000.jpg', 'PXL_20261029_100200000.jpg', 'PXL_20261029_095200000.webm'],
  pets: ['PXL_20261029_100900000.jpg', 'PXL_20250101_120000000.jpg'],
  food: ['PXL_20261029_100800000.jpg'],
  scenery: ['PXL_20261029_100700000.jpg'],
  documents: ['PXL_20261029_100600000.jpg'],
  other: ['PXL_20261029_100500000.jpg', 'PXL_20261029_095100000.webm', 'PXL_20261029_095000000.mp4'],
  screenshots: ['Screenshot_20261029-100400.png', 'IMG_20261029_100300.png'],
};
const sortPlan = (p) => Object.fromEntries(Object.keys(p).sort().map((k) => [k, p[k].slice().sort()]));

/* ---------- Core: names, folders, hashes ---------- */

test('kindOf: photos, videos, Android hidden files and other', async () => {
  const { ctx, page } = await newApp();
  const got = await page.evaluate(() => {
    const names = ['PXL_20261029_101500123.jpg', 'IMG_1.JPEG', 'a.png', 'b.webp', 'c.heic', 'd.HEIF', 'e.avif', 'f.gif', 'g.dng',
      'PXL_20261029_101500123.mp4', 'h.MOV', 'i.webm', 'j.3gp', 'k.mkv', 'l.m4v',
      '.trashed-1767225600-PXL_1.jpg', '.pending-1767225600-PXL_2.mp4', '.nomedia',
      'notes.txt', 'desktop.ini', 'noextension', 'jpg', 'photo.jpg.txt', 'archive.zip'];
    return names.map((n) => window.filter.core.kindOf(n));
  });
  eq(got, ['photo', 'photo', 'photo', 'photo', 'photo', 'photo', 'photo', 'photo', 'photo',
    'video', 'video', 'video', 'video', 'video', 'video',
    'hidden', 'hidden', 'hidden',
    'other', 'other', 'other', 'other', 'other', 'other'], 'kinds');
  await ctx.close();
}, { core: true });

test('readBatch stops at the limit, carries on from there, and counts every kind exactly', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const d = await window.__fx.big('Big', { photo: 400, video: 150, hidden: 50, other: 15, folder: 5 });
    const it = d.values();
    const c = window.filter.core;
    const a = await c.readBatch(it, { limit: 500, stallMs: 5000 });
    const b = await c.readBatch(it, { limit: 500, stallMs: 5000 });
    const z = await c.readBatch(it, { limit: 500, stallMs: 5000 });
    const sum = {};
    for (const k of Object.keys(a.counts)) sum[k] = a.counts[k] + b.counts[k];
    const names = new Set([...a.entries, ...b.entries].map((e) => e.name));
    return { a: [a.entries.length, a.done, a.stalled], b: [b.entries.length, b.done, b.stalled], z: [z.entries.length, z.done],
      sum, distinct: names.size, aSum: Object.values(a.counts).reduce((s, x) => s + x, 0),
      kindsMatch: [...a.entries, ...b.entries].every((e) => e.kind === (e.handle.kind === 'directory' ? 'folder' : c.kindOf(e.name))) };
  });
  eq(r.a, [500, false, false], 'first batch');
  eq(r.b, [120, true, false], 'second batch');
  eq(r.z, [0, true], 'a finished listing');
  eq(r.sum, { photo: 400, video: 150, folder: 5, hidden: 50, other: 15 }, 'counts over both batches');
  assert(r.distinct === 620, 'every entry read once, got ' + r.distinct);
  assert(r.aSum === 500, 'first batch counts add up to 500, got ' + r.aSum);
  assert(r.kindsMatch, 'each entry carries its kind');
  await ctx.close();
}, { core: true });

test('readBatch times the first entry and the whole batch', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const c = window.filter.core;
    const d = await window.__fx.big('Timed', { photo: 3, video: 0, hidden: 0, other: 0 });
    let t = 0; const now = () => (t += 10);
    const b = await c.readBatch(d.values(), { limit: 500, stallMs: 5000, now });
    const e = await c.readBatch((await window.__fx.dir('Empty')).values(), { limit: 500, stallMs: 5000, now });
    return { first: b.firstMs, ms: b.ms, n: b.entries.length, done: b.done, eFirst: e.firstMs, eDone: e.done, eN: e.entries.length };
  });
  eq([r.first, r.ms, r.n, r.done], [10, 20, 3, true], 'first entry 10 ms after the start, batch 20 ms');
  eq([r.eFirst, r.eDone, r.eN], [null, true, 0], 'an empty folder');
  await ctx.close();
}, { core: true });

test('readBatch reports a stall instead of hanging, and passes listing errors on', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const d = await window.__fx.big('Stall', { photo: 30, video: 0, hidden: 0, other: 0 });
    const t0 = performance.now();
    const b = await window.filter.core.readBatch(window.__fx.wrap(d, 'stallAfter7').values(), { limit: 500, stallMs: 250 });
    const wall = performance.now() - t0;
    let err = 'no error';
    try { await window.filter.core.readBatch({ next: () => Promise.reject(new DOMException('gone', 'NotFoundError')) }, { limit: 5, stallMs: 1000 }); }
    catch (e) { err = e.name; }
    return { n: b.entries.length, stalled: b.stalled, done: b.done, wall, err };
  });
  eq([r.n, r.stalled, r.done], [7, true, false], 'seven entries, then a stall');
  assert(r.wall >= 240 && r.wall < 1000, 'gave up after about 250 ms, took ' + r.wall);
  eq(r.err, 'NotFoundError', 'listing error passed on');
  await ctx.close();
}, { core: true });

test('sha256 matches Node for a known string and for random bytes; exists sees files and folders', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const c = window.filter.core;
    const d = await window.__fx.dir('Ex');
    await window.__fx.put(d, 'a.jpg', new Uint8Array([1]));
    await d.getDirectoryHandle('sub', { create: true });
    return {
      abc: await c.sha256(new Blob([new TextEncoder().encode('abc')])),
      empty: await c.sha256(new Blob([])),
      noise: await c.sha256(new Blob([window.__fx.noise(100003, 42)])),
      exists: [await c.exists(d, 'a.jpg'), await c.exists(d, 'b.jpg'), await c.exists(d, 'sub')],
    };
  });
  eq(r.abc, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'sha256("abc")');
  eq(r.empty, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'sha256 of nothing');
  const b = Buffer.alloc(100003); let x = 42;
  for (let i = 0; i < b.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 255; }
  eq(r.noise, sha(b), 'sha256 of 100 kB of noise');
  eq(r.exists, [true, false, true], 'exists');
  await ctx.close();
}, { core: true });

test('sha256: a big file is hashed a piece at a time and matches Node at every block edge, whatever the pieces', async () => {
  const { ctx, page } = await newApp();
  const sizes = [1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000003];
  const r = await page.evaluate(async (sizes) => {
    const c = window.filter.core, fx = window.__fx;
    const out = {};
    for (const n of sizes) {
      const b = fx.noise(n, n + 3), blob = new Blob([b]);
      const got = [];
      for (const piece of n > 1000 ? [65537, 1048576] : [1, 7, 63, 64, 65, 1000]) got.push(await c.sha256(blob, 0, piece));
      // Fed straight to the stream in uneven parts: 1, 2, 3, ... bytes.
      const h = c.sha256Stream();
      for (let at = 0, k = 1; at < n; at += k, k++) h.update(b.subarray(at, at + k));
      got.push(h.hex());
      out[n] = got;
    }
    const empty = c.sha256Stream(); empty.update(new Uint8Array(0));
    // A file too big to read whole: arrayBuffer() on the file itself refuses, as a 2 GB
    // video would on the phone; only its pieces can be read.
    const real = new Blob([fx.noise(5000, 77)]);
    const huge = { size: real.size, slice: (a, z) => real.slice(a, z), arrayBuffer: () => Promise.reject(new RangeError('too big to read whole')) };
    let whole = 'read';
    try { await c.sha256(huge, 10000); } catch (e) { whole = e.name; }
    return { out, empty: empty.hex(), huge: await c.sha256(huge, 4999, 999), whole, defaults: [c.HASH_WHOLE, c.HASH_PIECE] };
  }, sizes);
  for (const n of sizes) {
    const b = Buffer.alloc(n); let x = n + 3;
    for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; b[i] = x & 255; }
    const want = sha(b);
    r.out[n].forEach((got, k) => eq(got, want, n + ' bytes, way ' + k));
  }
  eq(r.empty, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'the stream on nothing');
  const hb = Buffer.alloc(5000); let y = 77;
  for (let i = 0; i < 5000; i++) { y ^= y << 13; y ^= y >>> 17; y ^= y << 5; hb[i] = y & 255; }
  eq(r.huge, sha(hb), 'a file over the limit is never read whole');
  eq(r.whole, 'RangeError', 'under the limit it is read whole (so the test above means something)');
  eq(r.defaults, [64 * 1048576, 4 * 1048576], 'photos (up to 64 MB) hashed whole, bigger files in 4 MB pieces');
  await ctx.close();
}, { core: true });

test('samePicture: the very same bytes only; one byte or one length apart is another picture', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core, a = [10, 20, 30, 255, 0, 7];
    return [c.samePicture(a, a.slice()), c.samePicture(a, [10, 20, 30, 255, 0, 8]), c.samePicture(a, [11, 20, 30, 255, 0, 7]),
      c.samePicture(a, a.slice(0, 5)), c.samePicture(a.slice(0, 5), a), c.samePicture([], [])];
  });
  eq(r, [true, false, false, false, false, true], 'same, last byte, first byte, shorter, longer, both empty');
  await ctx.close();
}, { core: true });

test('frameTimes, videoVote and meanVec: frames at 10, 50 and 90 %, frames that see nothing do not vote, frames averaged', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core, at = window.filter.config.frameAt;
    const f = (category, reason = category + ' why') => ({ category, reason });
    const v = (list) => { const x = c.videoVote(list); return [x.category, x.reason]; };
    return {
      times: [c.frameTimes(20, at), c.frameTimes(0, at), c.frameTimes(NaN, at), c.frameTimes(Infinity, at), c.frameTimes(-3, at)],
      at,
      votes: [
        v([f('people', '1 face, 0.90'), f('pets'), f('people', '2 faces, 0.95')]),
        v([f('other', 'nothing clear'), f('scenery', 'seashore 0.30, scenery 0.64'), f('other')]),
        v([f('other', 'nothing clear (best guess: golfcart 0.09)'), f('other'), f('other')]),
        v([f('people'), f('pets'), f('food')]),
        v([f('people'), f('pets'), f('other')]),
        v([f('pets'), f('pets'), f('pets', 'dog 0.80')]),
        v([f('people'), f('pets')]),
        v([f('food', 'pizza 0.70')]),
        v([]),
      ],
      stays: c.videoVote([f('a'), f('b'), f('c')], 'unsure').category,
      mean: [c.meanVec([[1, 2, 3], [3, 2, 1], [2, 2, 8]]), c.meanVec([[0.5, -1]]), c.meanVec([])],
    };
  });
  eq(r.at, [0.1, 0.5, 0.9], 'frames at 10, 50 and 90 % through');
  eq(r.times, [[2, 10, 18], [], [], [], []], 'times in seconds; none for a video whose length is not a real number');
  eq(r.votes, [
    ['people', '2 of 3 frames people: 1 face, 0.90'],
    ['scenery', '1 of 3 frames scenery: seashore 0.30, scenery 0.64'],
    ['other', 'nothing clear in any frame: nothing clear (best guess: golfcart 0.09)'],
    ['other', 'frames disagree: people, pets, food'],
    ['other', 'frames disagree: people, pets, other'],
    ['pets', '3 of 3 frames pets: pets why'],
    ['other', 'frames disagree: people, pets'],
    ['food', '1 of 1 frames food: pizza 0.70'],
    ['other', 'no frame could be read'],
  ], 'votes: frames that see nothing clear do not vote (Gary\'s scenery videos, 30/10/26)');
  eq(r.stays, 'unsure', 'frames that disagree stay where the run keeps what stays');
  eq(r.mean, [[2, 2, 4], [0.5, -1], []], 'averaged number by number');
  await ctx.close();
}, { core: true });

/* ---------- Core: choosing the newest photos ---------- */

test('dateKey reads the date from Pixel, camera and screenshot names', async () => {
  const { ctx, page } = await newApp();
  const got = await page.evaluate(() => ['PXL_20261029_101500123.jpg', 'IMG_20250101_000001.jpg', 'Screenshot_20261029-101500.png',
    'PXL_20261029_101500123.RAW-01.MP.COVER.jpg', 'VID_20240229235959.mp4', 'photo.jpg', 'PXL_2026.jpg', 'IMG_20261329_101500.jpg',
    'IMG_20261000_101500.jpg', 'IMG_20261032_101500.jpg', 'scan 20261029 101500.jpg'].map((n) => window.filter.core.dateKey(n)));
  eq(got, ['20261029101500', '20250101000001', '20261029101500', '20261029101500', '20240229235959', null, null, null, null, null, null], 'keys');
  await ctx.close();
}, { core: true });

test('pickNewest takes the newest not yet sorted, undated last, ties by name', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const p = (name) => ({ name });
    // Same-time and undated names are given in ascending order, so only the name tie-break puts them right.
    const photos = ['PXL_20261029_101500000.jpg', 'IMG_20261030_090000.jpg', 'beach.jpg', 'PXL_20250101_120000000.jpg',
      'holiday.jpg', 'PXL_20261031_080000000.jpg', 'PXL_20261030_090000000.jpg'].map(p);
    const c = window.filter.core;
    const all = c.pickNewest(photos, new Set(), 10);
    const some = c.pickNewest(photos, new Set(['PXL_20261031_080000000.jpg', 'beach.jpg']), 3);
    const none = c.pickNewest(photos, new Set(), 0);
    return { all: all.chosen.map((x) => x.name), some: some.chosen.map((x) => x.name), counts: [some.fresh, some.sorted], none: none.chosen.length };
  });
  eq(r.all, ['PXL_20261031_080000000.jpg', 'PXL_20261030_090000000.jpg', 'IMG_20261030_090000.jpg', 'PXL_20261029_101500000.jpg',
    'PXL_20250101_120000000.jpg', 'holiday.jpg', 'beach.jpg'], 'newest first, same time by name, undated last');
  eq(r.some, ['PXL_20261030_090000000.jpg', 'IMG_20261030_090000.jpg', 'PXL_20261029_101500000.jpg'], 'skips the sorted ones, takes 3');
  eq(r.counts, [5, 2], 'fresh and sorted counts');
  eq(r.none, 0, 'n = 0 takes nothing');
  await ctx.close();
}, { core: true });

/* ---------- Core: reading a photo's header ---------- */

test('imageInfo reads size, camera, orientation and the preview from a JPEG, both byte orders', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const fx = window.__fx, c = window.filter.core;
    const thumb = await fx.picture(1, { w: 320, h: 240 });
    const tb = new Uint8Array(await thumb.arrayBuffer());
    const out = {};
    for (const le of [false, true]) {
      const j = new Uint8Array(await (await fx.withExif(await fx.picture(0, { w: 1600, h: 1200 }), { orientation: 6, thumb, le })).arrayBuffer());
      const info = c.imageInfo(j);
      const slice = j.subarray(info.thumb.start, info.thumb.start + info.thumb.length);
      out[le ? 'le' : 'be'] = { format: info.format, w: info.width, h: info.height, make: info.make, model: info.model, o: info.orientation,
        thumbSame: slice.length === tb.length && slice.every((x, i) => x === tb[i]) };
    }
    const short = c.imageInfo(new Uint8Array(await (await fx.withExif(await fx.picture(0), { make: 'LG', model: 'G8', orientation: 3 })).arrayBuffer()));
    out.short = [short.make, short.model, short.orientation, short.thumb, short.width, short.height];
    const bare = c.imageInfo(new Uint8Array(await (await fx.picture(2, { w: 400, h: 300 })).arrayBuffer()));
    out.bare = [bare.format, bare.width, bare.height, bare.make, bare.orientation, bare.thumb];
    const png = c.imageInfo(new Uint8Array(await (await fx.picture(3, { w: 1344, h: 2992, type: 'image/png' })).arrayBuffer()));
    out.png = [png.format, png.width, png.height, png.make];
    out.webp = c.imageInfo(new Uint8Array(await (await fx.picture(3, { type: 'image/webp' })).arrayBuffer())).format;
    out.junk = c.imageInfo(fx.noise(5000, 3)).format;
    // Cut off part way through the camera data: no crash, no wild preview.
    const full = new Uint8Array(await (await fx.withExif(await fx.picture(0, { w: 1600, h: 1200 }), { thumb })).arrayBuffer());
    const cut = c.imageInfo(full.subarray(0, 300));
    out.cut = [cut.format, cut.make, cut.thumb];
    const bad = full.slice(); bad[15] = 0x99;   // break the TIFF magic number (42)
    out.bad = c.imageInfo(bad).make;
    const fill = new Uint8Array(full.length + 1); fill.set(full.subarray(0, 2)); fill[2] = 0xFF; fill.set(full.subarray(2), 3);   // a fill byte, allowed before any marker
    const fi = c.imageInfo(fill);
    out.fill = [fi.make, fi.width];
    out.o9 = c.imageInfo(new Uint8Array(await (await fx.withExif(await fx.picture(0), { orientation: 9 })).arrayBuffer())).orientation;
    return out;
  });
  for (const k of ['be', 'le']) eq(r[k], { format: 'jpeg', w: 1600, h: 1200, make: 'Google', model: 'Pixel 9 Pro XL', o: 6, thumbSame: true }, k);
  eq(r.short, ['LG', 'G8', 3, null, 320, 240], 'short strings stored inside the entry');
  eq(r.bare, ['jpeg', 400, 300, null, 1, null], 'no camera data');
  eq(r.png, ['png', 1344, 2992, null], 'PNG size');
  eq(r.webp, 'webp', 'WebP');
  eq(r.junk, null, 'not a picture');
  eq(r.cut, ['jpeg', 'Google', null], 'cut short: what was read, no preview');
  eq(r.bad, null, 'broken camera data ignored');
  eq(r.fill, ['Google', 1600], 'fill bytes before a marker are skipped');
  eq(r.o9, 1, 'an orientation outside 1 to 8 is ignored');
  await ctx.close();
}, { core: true });

test('tiles and facesFrom: five looks, a quarter needs more confidence, never counted twice', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    const t = c.tiles(500, 400);
    const runs = [
      { full: true, dets: [{ w: 100, h: 90, score: 0.9 }, { w: 30, h: 30, score: 0.95 }, { w: 80, h: 80, score: 0.74 }] },   // one counts
      { full: false, dets: [{ w: 60, h: 60, score: 0.86 }, { w: 50, h: 45, score: 0.9 }] },                                  // two in one quarter
      { full: false, dets: [{ w: 120, h: 120, score: 0.84 }] },                                                              // big but not sure enough for a quarter
    ];
    const one = (full, d) => c.facesFrom([{ full, dets: [d] }], 500, 400);
    return { t, f: c.facesFrom(runs, 500, 400),
      small: one(true, { w: 39, h: 31, score: 0.99 }), fullEdge: one(true, { w: 40, h: 10, score: 0.75 }), fullUnder: one(true, { w: 200, h: 200, score: 0.749 }),
      tileEdge: one(false, { w: 200, h: 200, score: 0.85 }), tileUnder: one(false, { w: 200, h: 200, score: 0.849 }), tall: one(true, { w: 10, h: 32, score: 0.8 }) };
  });
  eq(r.t, [{ x: 0, y: 0, w: 500, h: 400, full: true }, { x: 0, y: 0, w: 300, h: 240 }, { x: 200, y: 0, w: 300, h: 240 },
    { x: 0, y: 160, w: 300, h: 240 }, { x: 200, y: 160, w: 300, h: 240 }], 'tiles');
  eq(r.f, { count: 2, size: 0.225, score: 0.9 }, 'faces');
  eq(r.small.count, 0, 'too small (under 8 % of width and height)');
  eq([r.fullEdge.count, r.fullUnder.count], [1, 0], 'whole photo: 0.75 counts, just under does not');
  eq([r.tileEdge.count, r.tileUnder.count], [1, 0], 'a quarter: 0.85 counts, just under does not');
  eq([r.tall.count, r.tall.size], [1, 0.08], 'tall face measured against the height');
  await ctx.close();
}, { core: true });

test('objectsFrom: boxes per folder, confident and big enough, biggest and best kept', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    const d = (name, score, w, h) => ({ name, score, x: 0, y: 0, w, h });
    // The biggest boxes come first, so keeping the last one's size instead of the biggest would show.
    return c.objectsFrom([d('person', 0.7, 0.9, 0.899), d('cat', 0.9, 0.95, 0.95), d('person', 0.6, 0.9, 0.9),
      d('person', 0.9, 0.2, 0.5), d('person', 0.49, 0.6, 0.75), d('person', 0.95, 0.1, 0.0995),
      d('dog', 0.7, 0.25, 0.5), d('cat', 0.8, 0.12, 0.15), d('pizza', 0.65, 0.2, 0.25), d('laptop', 0.99, 0.6, 0.5), d('bowl', 0.9, 0.4, 0.5), d('person', 0.5, 0.1, 0.2)]);
  });
  eq(r.people, { count: 3, area: 0.8091, score: 0.9, name: 'person', best: 0.95, filled: 1, fillScore: 0.6 },
    'people: three count (one unsure, one too small); one fills the frame at 0.9 x 0.9; one just short of it counts');
  eq(r.pets, { count: 3, area: 0.9025, score: 0.9, name: 'cat', best: 0.9, filled: 0, fillScore: 0 }, 'pets: a cat filling the frame is still a cat');
  eq(r.food, { count: 1, area: 0.05, score: 0.65, name: 'pizza', best: 0.65, filled: 0, fillScore: 0 }, 'food: a bowl is not food');
  const near = await page.evaluate(() => window.filter.core.closerPeople([
    { name: 'person', score: 0.7, x: 0, y: 0, w: 0.3, h: 0.4 }, { name: 'person', score: 0.7, x: 0, y: 0, w: 0.3, h: 0.401 },
    { name: 'dog', score: 0.9, x: 0, y: 0, w: 0.1, h: 0.1 }, { name: 'person', score: 0.5, x: 0, y: 0, w: 0.1, h: 0.2 }]).map((b) => b.name + ' ' + b.h));
  eq(near, ['person 0.4', 'person 0.2'], 'the closer look adds people up to 12 % of the photo, and nothing else');
  await ctx.close();
}, { core: true });

test('grid, normBoxes and dedupe: parts edge to edge, boxes back on the whole photo, one thing counted once', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    const b = (name, score, x, y, w, h) => ({ name, score, x, y, w, h });
    const kept = (boxes) => c.dedupe(boxes).map((k) => k.name + ' ' + k.score);
    return {
      g: c.grid(1000, 800, 3, 0.45), one: c.grid(100, 80, 1, 1),
      norm: c.normBoxes([{ name: 'person', score: 0.8, x: 50, y: 40, w: 100, h: 200 }], 1000, 800, 550, 440),
      // a person seen in two overlapping parts, a person cut by a part's edge, two people side by side
      twice: kept([b('person', 0.7, 0.10, 0.10, 0.20, 0.40), b('person', 0.8, 0.12, 0.11, 0.20, 0.40)]),
      cut: kept([b('person', 0.9, 0.10, 0.10, 0.20, 0.40), b('person', 0.6, 0.10, 0.10, 0.08, 0.40)]),
      side: kept([b('person', 0.7, 0.10, 0.10, 0.20, 0.40), b('person', 0.8, 0.31, 0.10, 0.20, 0.40)]),
      touching: kept([b('person', 0.7, 0.10, 0.10, 0.20, 0.40), b('person', 0.8, 0.30, 0.10, 0.20, 0.40)]),
      // two 0.5 x 0.5 boxes 0.2 apart overlap by 0.43 (intersection over union): one; 0.23 apart, 0.37: two
      overlapSame: kept([b('person', 0.9, 0, 0, 0.5, 0.5), b('person', 0.8, 0.2, 0, 0.5, 0.5)]),
      overlapApart: kept([b('person', 0.9, 0, 0, 0.5, 0.5), b('person', 0.8, 0.23, 0, 0.5, 0.5)]),
      stacked: kept([b('person', 0.7, 0.10, 0.05, 0.20, 0.40), b('person', 0.8, 0.10, 0.50, 0.20, 0.40)]),
      labels: kept([b('person', 0.7, 0.10, 0.10, 0.20, 0.40), b('dog', 0.8, 0.10, 0.10, 0.20, 0.40)]),
      order: kept([b('person', 0.5, 0, 0, 0.2, 0.2), b('person', 0.9, 0.01, 0, 0.2, 0.2), b('person', 0.7, 0.02, 0, 0.2, 0.2)]),
    };
  });
  eq(r.g.length, 9, 'nine parts');
  eq(r.g[0], { x: 0, y: 0, w: 450, h: 360 }, 'first part at the top left');
  eq(r.g[4], { x: 275, y: 220, w: 450, h: 360 }, 'middle part centred');
  eq(r.g[8], { x: 550, y: 440, w: 450, h: 360 }, 'last part reaches the bottom right edge');
  eq(r.one, [{ x: 0, y: 0, w: 100, h: 80 }], 'a 1 x 1 grid is the whole photo');
  eq(r.norm, [{ name: 'person', score: 0.8, x: 0.6, y: 0.6, w: 0.1, h: 0.25 }], 'a box in a part, as shares of the whole photo');
  eq(r.twice, ['person 0.8'], 'seen twice, counted once, the surer box kept');
  eq(r.cut, ['person 0.9'], 'a box mostly inside another is the same person');
  eq(r.side, ['person 0.8', 'person 0.7'], 'two people side by side stay two');
  eq(r.touching, ['person 0.8', 'person 0.7'], 'boxes that only touch stay two');
  eq(r.labels, ['dog 0.8', 'person 0.7'], 'a dog and a person in one place stay apart');
  eq(r.overlapSame, ['person 0.9'], 'overlap over the sameBox bar: one');
  eq(r.overlapApart, ['person 0.9', 'person 0.8'], 'overlap under the bar: two');
  eq(r.stacked, ['person 0.8', 'person 0.7'], 'one above the other, same column: two');
  eq(r.order, ['person 0.9'], 'surest first');
  await ctx.close();
}, { core: true });

test('textLike: a page of text yes; plain, colourful, noisy and chequered pictures no', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const look = async (draw, w = 128, h = 170) => {
      const c = new OffscreenCanvas(w, h); const x = c.getContext('2d', { willReadFrequently: true });
      await draw(x, w, h);
      return window.filter.core.textLike(x.getImageData(0, 0, w, h).data, w, h);
    };
    const page = await look(async (x, w, h) => x.drawImage(await createImageBitmap(await window.__fx.textPage()), 0, 0, w, h));
    const white = await look((x, w, h) => { x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); });
    const shapes = await look(async (x, w, h) => x.drawImage(await createImageBitmap(await window.__fx.picture(4)), 0, 0, w, h));
    const noise = await look((x, w, h) => { const d = x.createImageData(w, h); d.data.set(window.__fx.noise(w * h * 4, 5)); for (let i = 3; i < d.data.length; i += 4) d.data[i] = 255; x.putImageData(d, 0, 0); });
    const chequer = await look((x, w, h) => { for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { x.fillStyle = (i + j) % 2 ? '#000' : '#fff'; x.fillRect(i * w / 4, j * h / 4, w / 4, h / 4); } });
    const yellow = await look((x, w, h) => { x.fillStyle = '#ffd040'; x.fillRect(0, 0, w, h); x.fillStyle = '#111'; x.font = '9px sans-serif'; for (let y = 10; y < h; y += 12) x.fillText('total 12.80 paid card', 4, y); });
    const dark = await look((x, w, h) => { x.fillStyle = '#222'; x.fillRect(0, 0, w, h); x.fillStyle = '#eee'; x.font = '9px sans-serif'; for (let y = 10; y < h; y += 12) x.fillText('total 12.80 paid card', 4, y); });
    // Each of these passes every rule but one.
    const stripes = await look((x, w, h) => { for (let i = 0; i < w; i += 2) { x.fillStyle = '#fff'; x.fillRect(i, 0, 1, h); x.fillStyle = '#000'; x.fillRect(i + 1, 0, 1, h); } });   // too much dark
    const block = await look((x, w, h) => { x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.fillStyle = '#000'; x.fillRect(20, 30, 50, 60); });   // no strokes, few edges
    const greyPaper = await look((x, w, h) => { x.fillStyle = '#969696'; x.fillRect(0, 0, w, h); x.fillStyle = '#111'; x.font = '9px sans-serif'; for (let y = 10; y < h; y += 12) x.fillText('total 12.80 paid card', 4, y); });   // not bright
    return { page, white: white.isText, shapes: shapes.isText, noise: noise.isText, chequer: chequer.isText, yellow, dark: dark.isText, stripes, block, greyPaper };
  });
  assert(r.page.isText, 'text page: ' + JSON.stringify(r.page));
  for (const k of ['white', 'shapes', 'noise', 'chequer', 'dark']) eq(r[k], false, k);
  assert(!r.stripes.isText && r.stripes.dark > 0.3 && r.stripes.bright >= 0.5 && r.stripes.edges >= 0.04, 'stripes fail on dark only: ' + JSON.stringify(r.stripes));
  assert(!r.block.isText && r.block.edges < 0.04 && r.block.dark >= 0.02 && r.block.dark <= 0.3, 'a black block fails on edges only: ' + JSON.stringify(r.block));
  assert(!r.greyPaper.isText && r.greyPaper.bright < 0.5 && r.greyPaper.edges >= 0.04 && r.greyPaper.sat <= 0.18, 'grey paper fails on brightness only: ' + JSON.stringify(r.greyPaper));
  assert(r.yellow.sat > 0.18 && !r.yellow.isText, 'text on strongly coloured paper does not count: ' + JSON.stringify(r.yellow));
  await ctx.close();
}, { core: true });

test('categorize: the rules in order, each threshold at its edge', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    const none = { count: 0, size: 0, score: 0 }, face = { count: 1, size: 0.3, score: 0.91 }, two = { count: 2, size: 0.2, score: 0.8 };
    const base = { name: 'PXL_20261029_101500000.jpg', format: 'jpeg', make: 'Google', width: 4080, height: 3072, faces: none, labels: [], text: false };
    const L = (index, name, score) => ({ index, name, score });
    const cases = {
      shotName: { ...base, name: 'Screenshot_20261029-101500.png', faces: face },
      shotShape: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 1344, height: 2992, faces: face },
      shotLandscape: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 2992, height: 1344 },
      shotEdges: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 800, height: 1600 },
      pngWithCamera: { ...base, name: 'IMG_1.png', format: 'png', width: 1344, height: 2992 },
      jpegScreenShape: { ...base, make: null, width: 1344, height: 2992 },
      pngSmall: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 672, height: 1496 },
      pngSquare: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 2000, height: 2000 },
      pngWide: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 1000, height: 2992 },
      pngNarrow: { ...base, name: 'IMG_1.png', format: 'png', make: null, width: 1530, height: 3000 },
      people: { ...base, faces: face, text: true, labels: [L(207, 'golden retriever', 0.9)] },
      people2: { ...base, faces: two },
      text: { ...base, text: true, labels: [L(963, 'pizza', 0.9)] },
      dogs: { ...base, labels: [L(207, 'golden retriever', 0.15), L(963, 'pizza', 0.2), L(208, 'Labrador retriever', 0.12)] },
      food: { ...base, labels: [L(963, 'pizza', 0.25)] },
      pizzaWins: { ...base, labels: [L(207, 'golden retriever', 0.3), L(963, 'pizza', 0.5)] },
      foodUnder: { ...base, labels: [L(963, 'pizza', 0.24)] },
      scenery: { ...base, labels: [L(978, 'seashore', 0.2), L(975, 'lakeside', 0.1)] },
      docs: { ...base, labels: [L(922, 'menu', 0.4)] },
      cat: { ...base, labels: [L(285, 'Egyptian cat', 0.3)] },
      eleventh: { ...base, labels: [...Array.from({ length: 10 }, (_, i) => L(600 + i, 'x' + i, 0.01)), L(963, 'pizza', 0.9)] },
      ends: { ...base, labels: [L(151, 'Chihuahua', 0.13), L(268, 'Mexican hairless', 0.13)] },
      outside: { ...base, labels: [L(269, 'timber wolf', 0.6), L(150, 'sea lion', 0.6), L(958, 'hay', 0.9)] },
      empty: { ...base },
      crowd: { ...base, objects: { people: { count: 2, area: 0.02, score: 0.55, name: 'person' } } },
      onePersonBig: { ...base, objects: { people: { count: 1, area: 0.08, score: 0.65, name: 'person' } } },
      onePersonSmall: { ...base, objects: { people: { count: 1, area: 0.079, score: 0.9, name: 'person' } } },
      onePersonUnsure: { ...base, objects: { people: { count: 1, area: 0.5, score: 0.649, name: 'person' } } },
      textOverDog: { ...base, text: true, objects: { pets: { count: 1, area: 0.5, score: 0.9, name: 'dog' } } },
      dogSeen: { ...base, objects: { pets: { count: 1, area: 0.03, score: 0.6, name: 'dog' } }, labels: [L(963, 'pizza', 0.9)] },
      dogSmall: { ...base, objects: { pets: { count: 1, area: 0.029, score: 0.9, name: 'dog' } } },
      dogUnsure: { ...base, objects: { pets: { count: 1, area: 0.3, score: 0.59, name: 'dog' } } },
      cakeSeen: { ...base, objects: { food: { count: 1, area: 0.2, score: 0.7, name: 'cake' } } },
      petsBeforeFood: { ...base, objects: { pets: { count: 1, area: 0.1, score: 0.7, name: 'cat' }, food: { count: 1, area: 0.4, score: 0.9, name: 'pizza' } } },
      restaurant: { ...base, labels: [L(762, 'restaurant', 0.6), L(567, 'frying pan', 0.2), L(909, 'wok', 0.2)] },
      weakPerson: { ...base, labels: [L(526, 'desk', 0.16)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.41 } } },
      weakPersonOnly: { ...base, objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.38 } } },
      closeUp: { ...base, labels: [L(600, 'hook', 0.1)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.89, filled: 1, fillScore: 0.89 } } },
      portrait: { ...base, text: true, labels: [L(834, 'suit', 0.6)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.94, filled: 1, fillScore: 0.94 } } },
      portraitEdge: { ...base, labels: [L(834, 'suit', 0.15), L(457, 'bow tie', 0.1)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.65, filled: 1, fillScore: 0.65 } } },
      portraitThin: { ...base, labels: [L(834, 'suit', 0.15), L(457, 'bow tie', 0.09)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.9, filled: 1, fillScore: 0.9 } } },
      portraitUnsure: { ...base, labels: [L(834, 'suit', 0.8)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.649, filled: 1, fillScore: 0.649 } } },
      jeans: { ...base, labels: [L(608, 'jean', 0.5), L(630, 'Loafer', 0.3)], objects: { people: { count: 0, area: 0, score: 0, name: null, best: 0.9, filled: 1, fillScore: 0.9 } } },
      suitNoPerson: { ...base, labels: [L(834, 'suit', 0.9)] },
    };
    return Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, c.categorize(v)]));
  });
  const cat = (k) => r[k].category;
  eq(['shotName', 'shotShape', 'shotLandscape', 'shotEdges'].map(cat), ['screenshots', 'screenshots', 'screenshots', 'screenshots'], 'screenshots first, even with a face');
  eq([r.shotName.reason, r.shotShape.reason], ['screenshot by its name', 'screen-sized picture with no camera data'], 'screenshot reasons');
  eq(['pngWithCamera', 'jpegScreenShape', 'pngSmall', 'pngSquare', 'pngWide', 'pngNarrow'].map(cat), ['other', 'other', 'other', 'other', 'other', 'other'], 'not screenshots');
  eq([cat('people'), r.people.reason], ['people', '1 face, 0.91'], 'a face beats text and labels');
  eq(r.people2.reason, '2 faces, 0.80', 'two faces');
  eq([cat('text'), r.text.reason], ['documents', 'mostly text'], 'text beats labels');
  eq([cat('dogs'), r.dogs.reason], ['pets', 'golden retriever 0.15, pets 0.27'], 'dog breeds add up and beat a single pizza');
  eq([cat('food'), cat('foodUnder')], ['food', 'other'], 'labelMin edge');
  eq(cat('pizzaWins'), 'food', 'the highest sum wins, whatever the group order');
  eq([cat('scenery'), cat('docs'), cat('cat')], ['scenery', 'documents', 'pets'], 'groups');
  eq(cat('eleventh'), 'other', 'only the top 10 labels count');
  eq(cat('ends'), 'pets', 'both ends of a range count');
  eq([cat('outside'), r.outside.reason], ['other', 'nothing clear (best guess: timber wolf 0.60)'], 'labels just outside the groups');
  eq([cat('empty'), r.empty.reason], ['other', 'nothing clear'], 'nothing at all');
  eq([cat('crowd'), r.crowd.reason], ['people', '2 people, 0.55'], 'two person boxes are people');
  eq([cat('onePersonBig'), r.onePersonBig.reason], ['people', 'a person, 0.65'], 'one big sure person, at both edges');
  eq([cat('onePersonSmall'), cat('onePersonUnsure')], ['other', 'other'], 'one person too small or too unsure');
  eq(cat('textOverDog'), 'documents', 'text comes before a seen dog');
  eq([cat('dogSeen'), r.dogSeen.reason], ['pets', 'dog 0.60 (seen)'], 'a seen dog beats food labels, at both edges');
  eq([cat('dogSmall'), cat('dogUnsure')], ['other', 'other'], 'a dog too small or too unsure');
  eq([cat('cakeSeen'), cat('petsBeforeFood')], ['food', 'pets'], 'seen food; pets before food');
  eq(cat('restaurant'), 'other', 'a restaurant, a frying pan or a wok is not food');
  eq(r.weakPerson.reason, 'nothing clear (best guess: desk 0.16; best person 0.41)', 'other shows the best person score');
  eq(r.weakPersonOnly.reason, 'nothing clear (best person 0.38)', 'with no labels too');
  eq([cat('portrait'), r.portrait.reason], ['people', 'a person filling the frame, 0.94 (suit 0.60)'], 'a tight portrait in a suit: people, before text');
  eq([cat('portraitEdge'), cat('portraitThin'), cat('portraitUnsure')], ['people', 'other', 'other'], 'clothes add up to 0.25 at a person score of 0.65: both edges');
  eq([cat('jeans'), cat('suitNoPerson')], ['other', 'other'], 'jeans and shoes are not worn-clothes evidence; a suit with no person is not people');
  eq([cat('closeUp'), r.closeUp.reason], ['other', 'nothing clear (best guess: hook 0.10; best person 0.89; a person fills the frame: a close-up, not counted)'], 'a close-up is said so');
  await ctx.close();
}, { core: true });

test('mapAhead keeps order, never runs more than depth ahead, stops on request, passes errors on', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const c = window.filter.core;
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    let inflight = 0, maxIn = 0;
    const load = async (x) => { inflight++; maxIn = Math.max(maxIn, inflight); await sleep(x % 3 ? 5 : 20); inflight--; return x * 10; };
    const seen = [];
    await c.mapAhead([1, 2, 3, 4, 5, 6, 7], 3, load, async (v, i) => { seen.push([v, i]); await sleep(2); });
    const stopped = [], loaded = [];
    await c.mapAhead([1, 2, 3, 4, 5, 6, 7, 8], 2, async (x) => { loaded.push(x); return x; }, (v) => { stopped.push(v); return v < 3; });
    let err = 'none';
    try { await c.mapAhead([1, 2, 3], 2, async (x) => { if (x === 2) throw new Error('bad ' + x); return x; }, () => {}); } catch (e) { err = e.message; }
    const empty = [];
    await c.mapAhead([], 3, async (x) => x, (v) => empty.push(v));
    return { seen, maxIn, stopped, loaded: loaded.length, err, empty: empty.length };
  });
  eq(r.seen, [[10, 0], [20, 1], [30, 2], [40, 3], [50, 4], [60, 5], [70, 6]], 'results in order');
  eq(r.maxIn, 3, 'at most 3 loading at once');
  eq(r.stopped, [1, 2, 3], 'stops when each returns false');
  assert(r.loaded <= 5, 'stopped early, loaded ' + r.loaded);
  eq(r.err, 'bad 2', 'a load error is passed on');
  eq(r.empty, 0, 'nothing to do');
  await ctx.close();
}, { core: true });

/* ---------- Core: by example ---------- */

test('cosine: same way 1, opposite -1, at right angles 0, all-zero 0, length does not matter', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core.cosine;
    return [c([1, 2, 3], [2, 4, 6]), c([1, 0], [-3, 0]), c([1, 0], [0, 5]), c([0, 0], [1, 1]), c([1, 1], [0, 0]), c([3, 4], [4, 3]), c([1, 0, 0], [1, 1, 0])];
  });
  eq(r, [1, -1, 0, 0, 0, 0.96, 0.7071067811865475], 'cosines');
  await ctx.close();
}, { core: true });

test('nearest: the closest example decides, each bar at its edge, unsure when like nothing or torn, reasons give best and runner-up', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const { core } = window.filter;
    const A = { name: 'receipts', examples: [{ name: 'a1.jpg', vec: [1, 0, 0] }, { name: 'a2.jpg', vec: [0.6, 0.8, 0] }] };
    const B = { name: 'hawker food', examples: [{ name: 'b1.jpg', vec: [0, 1, 0] }] };
    const C = { name: 'cats', examples: [{ name: 'c1.jpg', vec: [0, 0, 1] }] };
    const rules = { minSim: 0.5, minGap: 0.05 };
    const v = [0.6, 0, 0.8];                 // 0.80 from cats, 0.60 from receipts (a1), 0 from hawker food
    const top = core.cosine(v, C.examples[0].vec), second = core.cosine(v, A.examples[0].vec);
    const pick = (x) => [x.category, x.reason];
    return {
      plain: pick(core.nearest([1, 0, 0], [A, B, C], rules)),
      // the folder's closest example counts, not its first: a2 matches exactly, a1 only 0.6, hawker food 0.8
      closest: pick(core.nearest([0.6, 0.8, 0], [A, B, C], rules)),
      simEdge: pick(core.nearest(v, [A, B, C], { minSim: top, minGap: 0.05 })),
      simOver: pick(core.nearest(v, [A, B, C], { minSim: top + 1e-9, minGap: 0.05 })),
      gapEdge: pick(core.nearest(v, [A, B, C], { minSim: 0.5, minGap: top - second })),
      gapOver: pick(core.nearest(v, [A, B, C], { minSim: 0.5, minGap: top - second + 1e-9 })),
      torn: pick(core.nearest([1, 1, 0], [{ name: 'x', examples: [{ name: 'x.jpg', vec: [1, 0, 0] }] }, { name: 'y', examples: [{ name: 'y.jpg', vec: [0, 1, 0] }] }], rules)),
      alone: pick(core.nearest([1, 0.2, 0], [A], rules)),
      none: pick(core.nearest([1, 0, 0], [], rules)),
      empty: pick(core.nearest([1, 0, 0], [{ name: 'x', examples: [] }], rules)),
      emptyBeside: pick(core.nearest([1, 0, 0], [{ name: 'x', examples: [] }, A], rules)),
      best: core.nearest([1, 0, 0], [A, B, C], rules).best,
      next: core.nearest([0.6, 0.8, 0], [A, B, C], rules).next,
      defaults: [window.filter.RULES.minSim, window.filter.RULES.minGap],
    };
  });
  eq(r.plain, ['receipts', 'receipts 1.00 (like a1.jpg), next hawker food 0.00'], 'nearest folder; a tie for runner-up keeps folder order');
  eq(r.closest, ['receipts', 'receipts 1.00 (like a2.jpg), next hawker food 0.80'], 'a folder scores by its closest example');
  eq(r.simEdge, ['cats', 'cats 0.80 (like c1.jpg), next receipts 0.60'], 'exactly at minSim is enough');
  eq(r.simOver, ['unsure', 'nothing close: cats 0.80 (like c1.jpg), next receipts 0.60'], 'under minSim: unsure');
  eq(r.gapEdge, ['cats', 'cats 0.80 (like c1.jpg), next receipts 0.60'], 'a gap of exactly minGap is enough');
  eq(r.gapOver, ['unsure', 'too close to call: cats 0.80 (like c1.jpg), next receipts 0.60'], 'a gap under minGap: unsure');
  eq(r.torn, ['unsure', 'too close to call: x 0.71 (like x.jpg), next y 0.71'], 'halfway between two folders');
  eq(r.alone, ['receipts', 'receipts 0.98 (like a1.jpg), no other folder'], 'one folder: no gap to check');
  eq(r.none, ['unsure', 'no examples to compare with'], 'no folders');
  eq(r.empty, ['unsure', 'no examples to compare with'], 'a folder with no examples');
  eq(r.emptyBeside, ['receipts', 'receipts 1.00 (like a1.jpg), no other folder'], 'a folder with no examples is not a runner-up');
  eq(r.best, { folder: 'receipts', score: 1, example: 'a1.jpg' }, 'best kept for the details');
  eq(r.next, { folder: 'hawker food', score: 0.8, example: 'b1.jpg' }, 'runner-up kept for the details');
  eq(r.defaults, [0.32, 0.05], 'the bars set from Gary\'s first three runs');
  await ctx.close();
}, { core: true });

test('exampleProblem keeps filter\'s own names and hidden folders out; leastSureFirst puts the doubtful first', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const { core } = window.filter;
    const items = [{ n: 'a', score: 0.9 }, { n: 'b', score: 0.2 }, { n: 'c', score: null }, { n: 'd', score: 0.2 }, { n: 'e', score: 0.5 }];
    const sorted = core.leastSureFirst(items);
    return {
      names: ['receipts', 'hawker food', 'people', 'Other', 'UNSURE', 'filter-logs', 'Filter-Examples', '.thumbnails'].map(core.exampleProblem),
      order: sorted.map((x) => x.n), untouched: items.map((x) => x.n),
    };
  });
  const own = 'a name filter keeps for itself';
  eq(r.names, [null, null, null, own, own, own, own, 'hidden'], 'example folder names');
  eq(r.order, ['c', 'b', 'd', 'e', 'a'], 'no score first, then lowest first, ties in their order');
  eq(r.untouched, ['a', 'b', 'c', 'd', 'e'], 'the list given is not changed');
  await ctx.close();
}, { core: true });

/* ---------- Core: the safe copy ---------- */

// Runs core.safeCopy in the page on a fresh A -> A/to pair holding one file of
// random bytes. fault names a fault for the target folder.
async function copyCase(page, { size = 300000, fault = null, existing = false, clash = false, missing = false, hashWhole, hashPiece } = {}) {
  return page.evaluate(async ({ size, fault, existing, clash, missing, hashWhole, hashPiece }) => {
    const fx = window.__fx, c = window.filter.core;
    const tag = 'C' + Math.random().toString(36).slice(2, 8);
    const from = await fx.dir(tag), to = await fx.dir(tag + '/to');
    const name = 'PXL_20261029_101500123.jpg';
    const bytes = fx.noise(size, 9);
    await fx.put(from, name, bytes);
    const src = await from.getFileHandle(name);
    if (missing) await from.removeEntry(name);
    if (clash) await fx.put(to, name, fx.noise(1234, 5));
    const before = { from: await fx.tree(from), to: await fx.tree(to) };
    const ops = [], steps = [];
    const t = fx.wrap(to, fault, ops, 'to');
    const log = await c.safeCopy(src, name, t, { existing: new Set(existing ? [name] : []), onStep: (s) => steps.push(s), hashWhole, hashPiece });
    return {
      log, ops, steps, before, name,
      srcSha: await fx.sha(new Blob([bytes])),
      fromSha: (await fx.has(from, name)) ? await fx.shaOf(from, name) : null,
      toSha: (await fx.has(to, name)) ? await fx.shaOf(to, name) : null,
      toSize: (await fx.has(to, name)) ? (await (await to.getFileHandle(name)).getFile()).size : null,
      after: { from: await fx.tree(from), to: await fx.tree(to) },
    };
  }, { size, fault, existing, clash, missing, hashWhole, hashPiece });
}

test('safe copy: copies, reads the copy back, checks size and SHA-256, leaves the original as it was', async () => {
  const { ctx, page } = await newApp();
  const r = await copyCase(page);
  const L = r.log;
  eq([L.ok, L.skipped, L.step, L.copyMade], [true, false, 'done', true], 'outcome');
  eq([L.size, L.copySize], [300000, 300000], 'sizes');
  eq([L.sha256, L.copySha256], [r.srcSha, r.srcSha], 'hashes');
  eq([r.fromSha, r.toSha], [r.srcSha, r.srcSha], 'original unchanged, copy byte-identical');
  const top = (t) => Object.fromEntries(Object.entries(t).filter(([k]) => !k.startsWith('to/')));
  eq(top(r.after.from), top(r.before.from), 'source folder exactly as before');
  eq(r.steps, ['read original', 'check target', 'copy', 'read back', 'compare', 'done'], 'each step reported as it starts');
  assert(!L.reason, 'no reason on success: ' + L.reason);
  for (const k of ['hash', 'copy', 'readBack']) assert(typeof L.ms[k] === 'number' && L.ms[k] >= 0, 'time for ' + k);
  await ctx.close();
}, { core: true });

test('safe copy: a big file (a video) is hashed a piece at a time, and a changed byte is still caught', async () => {
  const { ctx, page } = await newApp();
  const ok = await copyCase(page, { hashWhole: 1000, hashPiece: 4099 });
  eq([ok.log.ok, ok.log.step, ok.log.sha256, ok.log.copySha256], [true, 'done', ok.srcSha, ok.srcSha], 'copied and checked, the same hash as the browser\'s');
  const bad = await copyCase(page, { fault: 'flip', hashWhole: 1000, hashPiece: 4099 });
  eq([bad.log.ok, bad.log.step, bad.log.reason], [false, 'compare', 'SHA-256 differs'], 'one changed byte caught');
  eq(bad.fromSha, bad.srcSha, 'original unchanged');
  await ctx.close();
}, { core: true });

test('safe copy: a name already listed in the target folder is skipped, nothing written', async () => {
  const { ctx, page } = await newApp();
  const r = await copyCase(page, { existing: true });
  eq([r.log.ok, r.log.skipped, r.log.step, r.log.copyMade, r.log.reason], [false, true, 'check target', false, 'already in the target folder'], 'outcome');
  eq(r.after, r.before, 'both folders as before');
  assert(!r.ops.some((o) => /createWritable|create$/.test(o)), 'nothing written: ' + r.ops.join(', '));
  await ctx.close();
}, { core: true });

test('safe copy: a file the listing missed is still never overwritten', async () => {
  const { ctx, page } = await newApp();
  const r = await copyCase(page, { clash: true });
  eq([r.log.ok, r.log.skipped, r.log.step], [false, true, 'check target'], 'outcome');
  eq(r.after, r.before, 'the file already there keeps its bytes');
  assert(!r.ops.some((o) => /createWritable/.test(o)), 'nothing written');
  await ctx.close();
}, { core: true });

test('safe copy: a disk that changes a byte is caught, both files kept', async () => {
  const { ctx, page } = await newApp();
  const r = await copyCase(page, { fault: 'flip' });
  const L = r.log;
  eq([L.ok, L.skipped, L.step, L.reason, L.copyMade], [false, false, 'compare', 'SHA-256 differs', true], 'outcome');
  eq(r.fromSha, r.srcSha, 'original unchanged');
  assert(r.toSha && r.toSha !== r.srcSha && r.toSize === 300000, 'the bad copy is left, same size, different bytes');
  await ctx.close();
}, { core: true });

test('safe copy: a short copy is caught by the size check', async () => {
  const { ctx, page } = await newApp();
  const r = await copyCase(page, { fault: 'truncate' });
  eq([r.log.ok, r.log.step, r.log.copySize], [false, 'compare', 299900], 'outcome');
  assert(/^size differs/.test(r.log.reason), 'reason names the size: ' + r.log.reason);
  eq(r.fromSha, r.srcSha, 'original unchanged');
  await ctx.close();
}, { core: true });

test('safe copy: a write that fails part way is abandoned and reported', async () => {
  const { ctx, page } = await newApp();
  const r = await copyCase(page, { fault: 'failMidWrite' });
  eq([r.log.ok, r.log.skipped, r.log.step], [false, false, 'copy'], 'outcome');
  assert(/NotReadableError: card removed/.test(r.log.reason), 'reason: ' + r.log.reason);
  assert(r.ops.includes('to abort ' + r.name), 'the half-written copy was abandoned');
  assert(!r.ops.some((o) => o.startsWith('to getFile ')), 'no read back after a failed write');
  eq(r.fromSha, r.srcSha, 'original unchanged');
  await ctx.close();
}, { core: true });

test('safe copy: a refused write and a missing original are reported, never thrown', async () => {
  const { ctx, page } = await newApp();
  const a = await copyCase(page, { fault: 'throwWrite' });
  eq([a.log.ok, a.log.step], [false, 'copy'], 'write refused');
  assert(/QuotaExceededError/.test(a.log.reason), 'reason: ' + a.log.reason);
  const b = await copyCase(page, { missing: true });
  eq([b.log.ok, b.log.skipped, b.log.step, b.log.copyMade], [false, false, 'read original', false], 'original gone');
  assert(/NotFoundError/.test(b.log.reason), 'reason: ' + b.log.reason);
  eq(b.after.to, {}, 'nothing created in the target');
  await ctx.close();
}, { core: true });

/* ---------- Core: the safe move and undo (F4) ---------- */

// Runs core.safeMove in the page on a fresh A -> A/to pair holding one file of
// random bytes. fault: for the target folder, as in copyCase. byName: the
// original's handle has no remove() of its own (deleted by name in its folder).
// src: 'changes' (the original changes during the copy), 'refuses' (its delete
// fails), 'unsupported' (its own remove() is not supported).
async function moveCase(page, { size = 300000, fault = null, existing = false, byName = false, src = null } = {}) {
  return page.evaluate(async ({ size, fault, existing, byName, src }) => {
    const fx = window.__fx, c = window.filter.core;
    const tag = 'M' + Math.random().toString(36).slice(2, 8);
    const from = await fx.dir(tag), to = await fx.dir(tag + '/to');
    const name = 'PXL_20261031_101500123.jpg';
    const bytes = fx.noise(size, 11);
    await fx.put(from, name, bytes);
    const ops = [], steps = [];
    const fromW = fx.wrap(from, null, ops, 'from');
    const real = await from.getFileHandle(name);
    let h = real, reads = 0;
    if (byName) h = { kind: 'file', name, getFile: () => real.getFile() };
    if (src === 'changes') h = { kind: 'file', name, async getFile() { const f = await real.getFile(); return reads++ ? new File([f], name, { lastModified: f.lastModified + 1000 }) : f; }, async remove() { ops.push('remove'); return real.remove(); } };
    if (src === 'refuses') h = { kind: 'file', name, getFile: () => real.getFile(), async remove() { throw new DOMException('the file is in use', 'NoModificationAllowedError'); } };
    if (src === 'unsupported') h = { kind: 'file', name, getFile: () => real.getFile(), async remove() { ops.push('remove tried'); throw new DOMException('not here', 'NotSupportedError'); } };
    const t = fx.wrap(to, fault, ops, 'to');
    const log = await c.safeMove(h, name, fromW, t, { existing: new Set(existing ? [name] : []), onStep: (st) => steps.push(st) });
    return {
      log, ops, steps, name,
      srcSha: await fx.sha(new Blob([bytes])),
      fromSha: (await fx.has(from, name)) ? await fx.shaOf(from, name) : null,
      toSha: (await fx.has(to, name)) ? await fx.shaOf(to, name) : null,
    };
  }, { size, fault, existing, byName, src });
}

test('safe move: copies, reads the copy back, checks it, and only then deletes the original through its own handle', async () => {
  const { ctx, page } = await newApp();
  const r = await moveCase(page);
  const L = r.log;
  eq([L.ok, L.moved, L.copyMade, L.skipped, L.deletedBy, L.step], [true, true, true, false, 'handle', 'done'], 'outcome');
  eq([L.sha256, L.copySha256, r.toSha, r.fromSha], [r.srcSha, r.srcSha, r.srcSha, null], 'the copy is byte-identical and the original gone');
  eq(r.steps, ['read original', 'check target', 'copy', 'read back', 'compare', 'check original', 'delete original', 'done'], 'each step in order');
  assert(!r.ops.some((o) => /removeEntry/.test(o)), 'no lookup by name: ' + r.ops.join(', '));
  for (const k of ['hash', 'copy', 'readBack', 'delete']) assert(typeof L.ms[k] === 'number' && L.ms[k] >= 0, 'time for ' + k);
  const b = await moveCase(page, { byName: true });
  eq([b.log.ok, b.log.deletedBy, b.fromSha, b.toSha], [true, 'name', null, b.srcSha], 'no remove() of its own: deleted by name');
  assert(b.ops.includes('from removeEntry ' + b.name), 'by name in its folder: ' + b.ops.join(', '));
  const u = await moveCase(page, { src: 'unsupported' });
  eq([u.log.ok, u.log.deletedBy, u.fromSha], [true, 'name', null], 'remove() not supported: deleted by name');
  await ctx.close();
}, { core: true });

test('safe move: a bad copy, a short copy, a failed write or a name already there deletes nothing', async () => {
  const { ctx, page } = await newApp();
  for (const [fault, step] of [['flip', 'compare'], ['truncate', 'compare'], ['failMidWrite', 'copy'], ['throwWrite', 'copy']]) {
    const r = await moveCase(page, { fault });
    eq([r.log.ok, r.log.moved, r.log.step, r.fromSha], [false, false, step, r.srcSha], fault + ': stopped, the original untouched');
    assert(!r.log.deletedBy && !r.ops.some((o) => /remove/.test(o)), fault + ': no delete tried');
  }
  const s = await moveCase(page, { existing: true });
  eq([s.log.ok, s.log.skipped, s.log.moved, s.fromSha, s.toSha], [false, true, false, s.srcSha, null], 'already there: skipped, nothing written or deleted');
  await ctx.close();
}, { core: true });

test('safe move: an original that changed during the copy is kept, and a refused delete is reported, never thrown', async () => {
  const { ctx, page } = await newApp();
  const c = await moveCase(page, { src: 'changes' });
  eq([c.log.ok, c.log.moved, c.log.step, c.log.reason], [false, false, 'check original', 'the original changed during the copy'], 'changed: stopped');
  eq([c.fromSha, c.toSha], [c.srcSha, c.srcSha], 'both kept');
  assert(!c.ops.includes('remove'), 'no delete tried');
  const f = await moveCase(page, { src: 'refuses' });
  eq([f.log.ok, f.log.moved, f.log.step], [false, false, 'delete original'], 'refused delete');
  assert(/^NoModificationAllowedError: the file is in use/.test(f.log.reason), 'reason: ' + f.log.reason);
  eq([f.fromSha, f.toSha], [f.srcSha, f.srcSha], 'the checked copy is kept, and so is the original');
  await ctx.close();
}, { core: true });

test('removeFile: through the handle, by name when the handle cannot, any other refusal passed on; listAll and stillThere', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const fx = window.__fx, c = window.filter.core, d = await fx.dir('R' + Math.random().toString(36).slice(2, 8)), out = {};
    for (const n of ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']) await fx.put(d, n, fx.noise(100, 3));
    out.all = [...(await c.listAll(d, { batch: 1, stallMs: 2000 })).names.keys()].sort();
    out.handle = await c.removeFile(await d.getFileHandle('a.jpg'), d, 'a.jpg');
    out.typeError = await c.removeFile({ remove() { throw new TypeError('no'); } }, d, 'b.jpg');
    out.none = await c.removeFile({}, d, 'c.jpg');
    try { await c.removeFile({ async remove() { throw new DOMException('busy', 'NoModificationAllowedError'); } }, d, 'd.jpg'); out.other = 'deleted'; }
    catch (e) { out.other = e.name; }
    const l = await c.listAll(d, { batch: 2, stallMs: 2000 });
    out.left = [...l.names.keys()].sort();
    out.stalled = l.stalled;
    out.still = c.stillThere(['a.jpg', 'd.jpg', 'x.jpg'], l.names);
    const stall = await c.listAll(fx.wrap(d, 'stallAfter0'), { batch: 2, stallMs: 50 });
    out.stall = [stall.stalled, stall.names.size];
    return out;
  });
  eq(r.all, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'], 'listAll reads batch after batch to the end');
  eq([r.handle, r.typeError, r.none, r.other], ['handle', 'name', 'name', 'NoModificationAllowedError'], 'which way each went');
  eq([r.left, r.stalled], [['d.jpg'], false], 'the listing reads every batch: only the refused one is left');
  eq(r.still, ['d.jpg'], 'stillThere: only what the listing still has');
  eq(r.stall, [true, 0], 'a stalled listing says so');
  await ctx.close();
}, { core: true });

test('undo: which files a log covers, what each needs, and the newest log', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    const items = [{ name: 'a', to: 'people', ok: true, copyMade: true }, { name: 'b', to: 'pets', ok: false, copyMade: true },
      { name: 'c', to: 'food', ok: false, skipped: true, copyMade: false }, { name: 'd', to: 'scenery', ok: true },
      { name: 'e', to: 'filter-examples', ok: true, copyMade: true }, { name: 'f', to: 'Filter-Logs', ok: true, copyMade: true },
      { name: 'g', to: '.hidden', ok: true, copyMade: true }, { name: 'h', to: 'a/b', ok: true, copyMade: true }, { name: 'i', to: 'blue sky', ok: true, copyMade: true },
      { name: 'j', ok: true, copyMade: true }, { name: 'k', to: 'other', copyMade: true }];
    return {
      items: c.undoItems({ items }).map((x) => x.name), none: c.undoItems(null).length,
      steps: [[true, false], [true, true], [false, true], [false, false]].map(([a, b]) => c.undoStep(a, b)),
      newest: c.newestLog(['run-261031-101500.json', 'run-261031-101500-2.json', 'run-261030-235959-9.json', 'undo-261031-120000.json', 'run-261031-1015.json', 'notes.txt']),
      plainLast: c.newestLog(['run-261031-101500-3.json', 'run-261031-101500.json', 'run-261031-101500-12.json']),
      undo: c.newestLog(['run-261031-101500.json', 'undo-261031-120000.json', 'undo-261031-115959.json'], 'undo-'),
      empty: c.newestLog(['notes.txt']),
    };
  });
  eq(r.items, ['a', 'b', 'd', 'i'], 'every file copied, done or not (old logs: ok), never a skipped one, never one of filter\'s own folders, a hidden one or a path');
  eq(r.none, 0, 'no log: nothing');
  eq(r.steps, ['move back', 'drop copy', 'nothing', 'missing'], 'what each place needs');
  eq([r.newest, r.plainLast, r.undo, r.empty], ['run-261031-101500-2.json', 'run-261031-101500-12.json', 'undo-261031-120000.json', null], 'the newest by time, then by its number');
  await ctx.close();
}, { core: true });

test('dropCopy: a copy is deleted only when byte-identical to its original; one that differs is kept', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async () => {
    const fx = window.__fx, c = window.filter.core, d = await fx.dir('D' + Math.random().toString(36).slice(2, 8)), sub = await d.getDirectoryHandle('people', { create: true });
    const bytes = fx.noise(5000, 4), flip = bytes.slice(); flip[2500] ^= 1;
    const out = {};
    const one = async (copyBytes, opts) => {
      await fx.put(d, 'x.jpg', bytes); await fx.put(sub, 'x.jpg', copyBytes);
      const L = await c.dropCopy(await sub.getFileHandle('x.jpg'), sub, 'x.jpg', await d.getFileHandle('x.jpg'), opts);
      return { L, copy: await fx.has(sub, 'x.jpg'), orig: (await fx.has(d, 'x.jpg')) && await fx.shaOf(d, 'x.jpg') };
    };
    const steps = [];
    out.same = await one(bytes, { onStep: (s) => steps.push(s) });
    out.steps = steps;
    out.flip = await one(flip);
    out.short = await one(bytes.slice(0, 4999));
    out.piece = await one(flip, { hashWhole: 100, hashPiece: 333 });
    out.sha = await fx.sha(new Blob([bytes]));
    out.gone = await c.dropCopy(await sub.getFileHandle('x.jpg'), sub, 'x.jpg', { kind: 'file', getFile() { throw new DOMException('gone', 'NotFoundError'); } });
    return out;
  });
  eq([r.same.L.ok, r.same.L.removed, r.same.L.deletedBy, r.same.copy, r.same.orig], [true, true, 'handle', false, r.sha], 'identical: the copy removed, the original kept');
  eq(r.steps, ['read both', 'delete copy', 'done'], 'steps');
  for (const k of ['flip', 'short', 'piece']) {
    eq([r[k].L.ok, r[k].L.removed, r[k].L.differs, r[k].copy, r[k].orig], [false, false, true, true, r.sha], k + ': both kept');
  }
  assert(/SHA-256/.test(r.flip.L.reason) && /size/.test(r.short.L.reason), 'reasons: ' + r.flip.L.reason + ' | ' + r.short.L.reason);
  eq([r.gone.ok, r.gone.removed, r.gone.differs, r.gone.step], [false, false, false, 'read both'], 'an original that cannot be read: nothing deleted, reported');
  await ctx.close();
}, { core: true });

/* ---------- App ---------- */

test('start: sorting room page, one orange button, nothing to tap under 44 px', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => ({
    bg: getComputedStyle(document.body).backgroundColor,
    screen: window.filter.state.screen,
    pick: [document.querySelector('#btn-pick').textContent, document.querySelector('#btn-pick').classList.contains('btn-primary')],
    allow: document.querySelector('#btn-allow').hidden,
    status: document.querySelector('#status').textContent,
    small: [...document.querySelectorAll('button')].filter((b) => b.offsetParent && (b.offsetWidth < 44 || b.offsetHeight < 44)).map((b) => b.id || b.textContent),
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));
  eq(r.bg, 'rgb(242, 242, 244)', 'floor colour (light)');
  eq([r.screen, r.pick, r.allow, r.status], ['start', ['Pick a folder', true], true, 'no folder yet'], 'start screen');
  eq(r.small, [], 'tap targets under 44 px');
  eq(r.overflow, false, 'no sideways scroll at phone width');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('dark mode follows the phone: dark floor, the same purple strip and orange button, the tray still neutral', async () => {
  const { ctx, page } = await newApp({ colorScheme: 'dark' });
  const r = await page.evaluate(() => {
    const cs = (q) => getComputedStyle(document.querySelector(q));
    return { bg: getComputedStyle(document.body).backgroundColor, strip: cs('.strip').backgroundColor, pick: cs('#btn-pick').backgroundColor,
      tray: getComputedStyle(document.documentElement).getPropertyValue('--tray').trim() };
  });
  eq(r, { bg: 'rgb(22, 20, 27)', strip: 'rgb(75, 29, 143)', pick: 'rgb(242, 107, 29)', tray: '#3A3A3A' }, 'dark tokens');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('setup: picking the camera folder lists it and counts what is new', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  eq(await screen(page), 'setup', 'screen');
  const r = await rowsOf(page, '#setup-rows');
  assert(/^15 in [\d.]+ s$/.test(r.Entries), 'entries: ' + r.Entries);
  eq([r.Photos, r.Videos, r['Already sorted'], r['Not yet sorted']], ['10', '3', '0', '13'], 'counts (hidden files and text left out)');
  const st = await page.evaluate(() => [document.querySelector('#newest').value, document.querySelector('#btn-sort').disabled, document.querySelector('#btn-sort').textContent,
    document.querySelector('#status').textContent, document.querySelector('label[for="newest"]').textContent, document.querySelector('#by-cap').textContent]);
  eq(st, ['13', false, 'Sort', 'folder ▸ Camera', 'Newest photos and videos to sort',
    'Each photo goes to the folder filter knows that fits what is in it; each video by three of its frames. By example needs a filter-examples/ folder here.'], 'newest set to what is there, photos and videos together');
  await ctx.close();
});

test('run and review: each photo lands in the right folder, grid per folder, other stays', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await page.evaluate(() => {
    window.__calls = {};
    window.filter.recog.override = (e, b) => { window.__calls[e.name] = (window.__calls[e.name] || 0) + 1; return window.__standIn(e, b); };
  });
  await sort(page);
  const calls = await page.evaluate(() => [window.__calls, window.filter.state.lastRun.closer]);
  const twice = Object.keys(calls[0]).filter((n) => calls[0][n] === 2).sort();
  eq(twice, ['PXL_20250101_120000000.jpg', 'PXL_20261029_100600000.jpg', 'PXL_20261029_100700000.jpg',
    'PXL_20261029_100800000.jpg', 'PXL_20261029_100900000.jpg', 'PXL_20261029_101000000.jpg'], 'closer look for everything not already people or a screenshot');
  eq([calls[0]['PXL_20261029_100200000.jpg'], calls[0]['Screenshot_20261029-100400.png'], calls[0]['IMG_20261029_100300.png'], calls[0]['PXL_20261029_100500000.jpg'], calls[1]],
    [1, 1, 1, 1, 9], 'people, screenshots and close-ups (a person filling the frame) skip it');
  eq([calls[0]['PXL_20261029_095200000.webm'], calls[0]['PXL_20261029_095100000.webm'], calls[0]['PXL_20261029_095000000.mp4']], [4, 5, undefined],
    'a video\'s three frames each looked at, with a closer look for the frames that are not people; a video that cannot be played not at all');
  eq(await screen(page), 'review', 'screen');
  eq(sortPlan(await plan(page)), sortPlan(EXPECTED_PLAN), 'plan');
  const r = await page.evaluate(() => ({
    heads: [...document.querySelectorAll('.group-head')].map((h) => h.textContent),
    thumbs: [...document.querySelectorAll('.ph img')].map((i) => i.src.slice(0, 5)),
    tags: [...document.querySelectorAll('.ph')].filter((b) => b.querySelector('.vid')).map((b) => [window.filter.state.plan[b.dataset.index].name, b.querySelector('.vid').textContent, !!b.querySelector('img')]),
    labels: [...document.querySelectorAll('.group[data-category="people"] .ph')].map((b) => b.getAttribute('aria-label')),
    copy: [document.querySelector('#btn-copy').textContent, document.querySelector('#btn-copy').hidden],
    edge: document.querySelector('#bar-edge').textContent,
    reasons: Object.fromEntries(window.filter.state.plan.map((p) => [p.name, p.reason])),
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));
  eq(r.heads, ['people ▸ 3', 'pets ▸ 2', 'food ▸ 1', 'screenshots ▸ 2', 'documents ▸ 1', 'scenery ▸ 1', 'other ▸ 3stay here, not copied'], 'groups in order');
  assert(r.thumbs.length === 12 && r.thumbs.every((s) => s === 'blob:'), 'a thumbnail for every photo and every video that plays: ' + r.thumbs.length);
  eq(r.tags, [['PXL_20261029_095200000.webm', '▶ 0:01', true], ['PXL_20261029_095100000.webm', '▶ 0:01', true], ['PXL_20261029_095000000.mp4', '▶', false]], 'videos tagged with their length');
  eq(r.labels[2], 'PXL_20261029_095200000.webm, video, people', 'a video says so to a screen reader');
  eq(r.copy, ['Copy 10', false], 'copy button');
  eq(r.edge, '10 photos, 3 videos ▸ 3 stay', 'film edge');
  eq(r.reasons['PXL_20261029_095200000.webm'], '2 of 3 frames people: 1 face, 0.90', 'a video: two frames of three see a face');
  eq(r.reasons['PXL_20261029_095100000.webm'], 'frames disagree: people, other, pets', 'a video whose frames disagree stays');
  assert(/^could not open: Error: cannot play it/.test(r.reasons['PXL_20261029_095000000.mp4']), 'a video that cannot be played stays: ' + r.reasons['PXL_20261029_095000000.mp4']);
  eq(r.reasons['PXL_20261029_100900000.jpg'], 'golden retriever 0.40, pets 0.60', 'reason kept for the sheet');
  eq(r.reasons['IMG_20261029_100300.png'], 'screen-sized picture with no camera data', 'screenshot by shape');
  eq(r.reasons['PXL_20261029_100600000.jpg'], 'mostly text', 'text page found by the real text check');
  eq(r.reasons['PXL_20261029_101000000.jpg'], '3 people, 0.70 (closer look)', 'the classroom: people found by the closer look, not food from "restaurant"');
  eq(r.reasons['PXL_20261029_100500000.jpg'], 'nothing clear (best guess: hook 0.12; best person 0.89; a person fills the frame: a close-up, not counted)',
    'the hand close-up: a quarter-only face at 0.80, a frame-filling "person" and big pieces in the closer look are not people');
  eq(r.reasons['PXL_20250101_120000000.jpg'], 'cat 0.80 (seen)', 'a cat box');
  eq(r.reasons['PXL_20261029_100200000.jpg'], 'a person filling the frame, 0.94 (suit 0.60)', 'a tight portrait in a suit is people');
  eq(r.overflow, false, 'no sideways scroll');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('a video frame the browser refuses at first is tried again a little later; one it always refuses leaves the video in other', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  // Like Gary's first video run (30/10/26): the seek is done, but the frame is "not usable".
  await page.evaluate(() => {
    const real = window.createImageBitmap;
    window.__refused = [];
    window.__refuse = 'first';
    window.createImageBitmap = (src, ...rest) => {
      if (src instanceof HTMLVideoElement) {
        const again = window.__refused.length && window.__refused[window.__refused.length - 1].src === src && window.__refused[window.__refused.length - 1].done === false;
        if (window.__refuse === 'always' || (window.__refuse === 'first' && !again)) {
          window.__refused.push({ src, at: src.currentTime, done: false });
          return Promise.reject(new DOMException("Failed to execute 'createImageBitmap' on 'Window': The image source is not usable.", 'InvalidStateError'));
        }
        if (again) window.__refused[window.__refused.length - 1].done = true;
      }
      return real(src, ...rest);
    };
  });
  await sort(page);
  let p = await page.evaluate(() => Object.fromEntries(window.filter.state.plan.filter((x) => x.kind === 'video').map((x) => [x.name, [x.category, x.reason]])));
  eq(p['PXL_20261029_095200000.webm'], ['people', '2 of 3 frames people: 1 face, 0.90'], 'every frame refused once, then taken 0.1 s later');
  eq(p['PXL_20261029_095100000.webm'], ['other', 'frames disagree: people, other, pets'], 'the other video too');
  eq(await page.evaluate(() => window.__refused.length), 6, 'each of the 6 frames refused once');
  await page.click('#btn-restart'); await page.click('#btn-restart');
  await page.evaluate(() => { window.__refused = []; window.__refuse = 'always'; });
  await sort(page);
  p = await page.evaluate(() => Object.fromEntries(window.filter.state.plan.filter((x) => x.kind === 'video').map((x) => [x.name, [x.category, x.reason]])));
  for (const n of ['PXL_20261029_095200000.webm', 'PXL_20261029_095100000.webm']) {
    eq(p[n][0], 'other', n + ' stays');
    assert(/^could not open: InvalidStateError: .*not usable\.$/.test(p[n][1]), n + ': ' + p[n][1]);
  }
  const at = await page.evaluate(() => window.__refused.map((r) => r.at));
  eq(at.length, 6, 'three tries for the first frame of each video, then it gives up');
  assert(Math.abs(at[1] - at[0] - 0.1) < 0.02 && Math.abs(at[2] - at[0] - 0.2) < 0.02, 'each try 0.1 s later: ' + at.join(', '));
  // A browser that cannot say which frame it shows: the frames are still taken, and marked.
  await page.click('#btn-restart'); await page.click('#btn-restart');
  await page.evaluate(() => { window.__refuse = 'never'; delete HTMLVideoElement.prototype.requestVideoFrameCallback; });
  await sort(page);
  const line = (await page.evaluate(() => window.filter.runDetails())).split('\n').find((l) => l.startsWith('PXL_20261029_095200000.webm'));
  assert(/^PXL_20261029_095200000\.webm ▸ people: 2 of 3 frames people: .* \[frames: 0\.1 s \(frame not confirmed\) people, /.test(line), 'unconfirmed frames said so: ' + line);
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('a frame that comes out as the very picture of an earlier one is taken again a little later; one that always does is kept and marked', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  // Like Gary's runs (05/11/26): the browser says the right frame is on show, but the
  // picture taken is the one before. Here a video's first picture is handed over again
  // in place of the second ('once'), or of every later one ('always').
  await page.evaluate(() => {
    const real = window.createImageBitmap, first = new Map();
    window.__caps = [];
    window.__stale = 'once';
    window.createImageBitmap = async (src, ...rest) => {
      if (!(src instanceof HTMLVideoElement)) return real(src, ...rest);
      const n = window.__caps.filter((c) => c.src === src).length;
      const stale = first.has(src) && (window.__stale === 'always' || (window.__stale === 'once' && n === 1));
      window.__caps.push({ src, at: src.currentTime, stale });
      if (stale) return real(first.get(src));
      const b = await real(src, ...rest);
      if (!first.has(src)) first.set(src, await real(b));
      return b;
    };
  });
  await sort(page);
  const videos = () => page.evaluate(() => Object.fromEntries(window.filter.state.plan.filter((x) => x.kind === 'video' && x.frames)
    .map((x) => [x.name, [x.category, x.frames.map((f) => f.category + (f.repeat ? ' repeat' : ''))]])));
  let v = await videos();
  eq(v['PXL_20261029_095100000.webm'], ['other', ['people', 'other', 'pets']], 'the stale picture caught and taken again: red, green, blue as recorded');
  eq(v['PXL_20261029_095200000.webm'], ['people', ['people', 'people', 'pets']], 'and in the other video');
  const caps = await page.evaluate(() => window.__caps.map((c) => [Math.round(c.at * 10) / 10, c.stale]));
  eq(caps.length, 8, 'one picture more per video');
  assert(caps[1][1] && !caps[2][1] && Math.abs(caps[2][0] - caps[1][0] - 0.1) < 0.05, 'taken again 0.1 s later: ' + JSON.stringify(caps.slice(0, 4)));
  await page.click('#btn-restart'); await page.click('#btn-restart');
  await page.evaluate(() => { window.__caps = []; window.__stale = 'always'; });
  await sort(page);
  v = await videos();
  eq(v['PXL_20261029_095100000.webm'], ['people', ['people', 'people repeat', 'people repeat']], 'always the first picture: kept after 3 tries, marked');
  eq(await page.evaluate(() => window.__caps.length), 14, 'three tries for each later frame');
  const line = (await page.evaluate(() => window.filter.runDetails())).split('\n').find((l) => l.startsWith('PXL_20261029_095100000.webm'));
  assert(/\[frames: 0\.1 s people, [^;]*; 0\.\d s \(same picture as an earlier frame\) people, [^;]*; 1\.\d s \(same picture as an earlier frame\) people, /.test(line), 'marked in the run details: ' + line);
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('the screen is kept on while filter works; a video read while filter left the screen is read again', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await page.evaluate(() => {
    // A stand-in for the browser's screen lock, and a way to send filter off screen and back.
    // Like the phone, the browser lets go of the lock when filter leaves the screen.
    window.__locks = [];
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async (type) => {
      const l = new EventTarget(); l.type = type; l.released = false;
      l.release = async () => { if (!l.released) { l.released = true; l.dispatchEvent(new Event('release')); } };
      window.__locks.push(l); return l;
    } } });
    let vis = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
    window.__setVis = (v) => {
      vis = v;
      if (v === 'hidden') for (const l of window.__locks) l.release();
      document.dispatchEvent(new Event('visibilitychange'));
    };
    // Gary leaves filter while the first video is read: that frame is refused (the
    // browser stops decoding off screen); he comes back 300 ms later.
    const real = window.createImageBitmap;
    window.__videoGrabs = 0;
    window.createImageBitmap = (src, ...rest) => {
      if (src instanceof HTMLVideoElement && window.__videoGrabs++ === 0) {
        window.__setVis('hidden');
        setTimeout(() => window.__setVis('visible'), 300);
        return Promise.reject(new DOMException('The image source is not usable.', 'InvalidStateError'));
      }
      return real(src, ...rest);
    };
    window.__heldDuringRun = false;
    const o = window.filter.recog.override;
    window.filter.recog.override = (e, b) => { if (window.__locks.some((l) => !l.released)) window.__heldDuringRun = true; return o(e, b); };
  });
  await sort(page);
  const r = await page.evaluate(() => ({
    v1: window.filter.state.plan.find((p) => p.name === 'PXL_20261029_095200000.webm'),
    v2: window.filter.state.plan.find((p) => p.name === 'PXL_20261029_095100000.webm').category,
    grabs: window.__videoGrabs, locks: window.__locks.map((l) => [l.type, l.released]), held: window.__heldDuringRun,
    caps: [...document.querySelectorAll('.awake-cap')].map((c) => c.textContent),
  }));
  eq([r.v1.category, r.v1.reason, r.v1.frames.map((f) => f.sure)], ['people', '2 of 3 frames people: 1 face, 0.90', [true, true, true]], 'the video caught off screen was read again whole');
  eq(r.v2, 'other', 'the next video as before');
  eq(r.grabs, 10, 'the first video read twice (1 refused + 3 thrown away, then 3), the second once (3)');
  assert(r.held, 'the screen lock was held while the models worked');
  eq(r.locks, [['screen', true], ['screen', true]], 'taken at the start, given up off screen, taken again on return, and let go when the run ended');
  eq(r.caps[0], 'The screen stays on while filter works. If you leave filter, it waits and carries on when you come back.', 'the run screen says so');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('review: tapping a photo and choosing a folder sends it there, marked in amber', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await sort(page);
  await page.click('.group[data-category="other"] .ph');
  const sheet = await page.evaluate(() => ({
    open: !document.querySelector('#sheet').hidden,
    name: document.querySelector('#sheet-name').textContent,
    why: document.querySelector('#sheet-why').textContent,
    pressed: [...document.querySelectorAll('#sheet-targets button')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.category),
    targets: [...document.querySelectorAll('#sheet-targets button')].map((b) => b.textContent),
  }));
  eq([sheet.open, sheet.name, sheet.pressed], [true, 'PXL_20261029_100500000.jpg', ['other']], 'sheet');
  eq(sheet.why, 'filter said other: nothing clear (best guess: hook 0.12; best person 0.89; a person fills the frame: a close-up, not counted)', 'why');
  eq(sheet.targets, ['people', 'pets', 'food', 'screenshots', 'documents', 'scenery', 'other (stays)'], 'folders offered');
  await page.click('#sheet-targets button[data-category="food"]');
  const p = await plan(page);
  eq(p.food.slice().sort(), ['PXL_20261029_100500000.jpg', 'PXL_20261029_100800000.jpg'], 'moved to food');
  eq(p.other, ['PXL_20261029_095100000.webm', 'PXL_20261029_095000000.mp4'], 'only the videos left in other');
  const r = await page.evaluate(() => ({ changed: document.querySelectorAll('.ph.changed').length, copy: document.querySelector('#btn-copy').textContent, sheet: document.querySelector('#sheet').hidden }));
  eq(r, { changed: 1, copy: 'Copy 11', sheet: true }, 'marked, counted, sheet closed');
  await page.click('.group[data-category="pets"] .ph');
  await page.click('#sheet-cancel');
  eq((await plan(page)).pets.length, 2, 'cancel changes nothing');
  await ctx.close();
});

test('review: a long press starts picking several, taps add and leave out, Send to puts them all in one folder', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await sort(page);
  const tile = (name) => page.evaluate((n) => window.filter.state.plan.findIndex((p) => p.name === n), name).then((i) => '.ph[data-index="' + i + '"]');
  const press = async (sel, ms = 700) => {
    await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
    const b = await page.locator(sel).boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up();
  };
  const bar = () => page.evaluate(() => ({
    picked: [...document.querySelectorAll('.ph.picked')].map((b) => window.filter.state.plan[b.dataset.index].name).sort(),
    edge: document.querySelector('#bar-edge').textContent,
    shown: ['#btn-restart', '#btn-copy', '#btn-pick-cancel', '#btn-pick-send'].filter((s) => !document.querySelector(s).hidden),
    sheet: !document.querySelector('#sheet').hidden,
    small: [...document.querySelectorAll('button')].filter((b) => b.offsetParent && (b.offsetWidth < 44 || b.offsetHeight < 44)).map((b) => b.id || b.textContent),
  }));
  const pizza = await tile('PXL_20261029_100800000.jpg'), sea = await tile('PXL_20261029_100700000.jpg'), clip = await tile('PXL_20261029_095200000.webm');
  await press(sea, 200);
  let r = await bar();
  eq([r.picked, r.sheet], [[], true], 'a short press is a tap: the sheet for that one');
  await page.click('#sheet-cancel');
  await press(pizza);
  r = await bar();
  eq([r.picked, r.edge, r.shown, r.sheet], [['PXL_20261029_100800000.jpg'], '1 photo picked', ['#btn-pick-cancel', '#btn-pick-send'], false], 'a long press picks it, no sheet');
  eq(r.small, [], 'tap targets while picking');
  await page.click(sea); await page.click(clip);
  r = await bar();
  eq([r.picked, r.edge], [['PXL_20261029_095200000.webm', 'PXL_20261029_100700000.jpg', 'PXL_20261029_100800000.jpg'], '2 photos, 1 video picked'], 'taps pick more');
  await page.click(sea);
  eq((await bar()).picked, ['PXL_20261029_095200000.webm', 'PXL_20261029_100800000.jpg'], 'a tap on a picked one leaves it out');
  await page.click('#btn-pick-send');
  const sheet = await page.evaluate(() => ({ name: document.querySelector('#sheet-name').textContent, why: document.querySelector('#sheet-why').textContent,
    pressed: [...document.querySelectorAll('#sheet-targets button')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.category) }));
  eq(sheet, { name: '1 photo, 1 video picked', why: 'All of them go to the folder you choose.', pressed: [] }, 'the sheet for several, from two folders');
  await page.click('#sheet-targets button[data-category="scenery"]');
  const p = await plan(page);
  eq(p.scenery.slice().sort(), ['PXL_20261029_095200000.webm', 'PXL_20261029_100700000.jpg', 'PXL_20261029_100800000.jpg'], 'both sent to scenery');
  eq(p.food, undefined, 'food now empty');
  r = await bar();
  eq([r.picked, r.shown, r.edge], [[], ['#btn-restart', '#btn-copy'], '10 photos, 3 videos ▸ 3 stay'], 'picking ends');
  eq(await page.evaluate(() => document.querySelectorAll('.ph.changed').length), 2, 'both marked as changed');
  // Cancel, and leaving out the last one, end picking with nothing changed.
  await press(sea);
  eq((await bar()).picked, ['PXL_20261029_100700000.jpg'], 'picking again');
  await page.click('#btn-pick-cancel');
  r = await bar();
  eq([r.picked, r.shown], [[], ['#btn-restart', '#btn-copy']], 'cancel ends picking');
  await press(sea);
  eq((await bar()).shown, ['#btn-pick-cancel', '#btn-pick-send'], 'picking again');
  await page.click(sea);
  eq((await bar()).shown, ['#btn-restart', '#btn-copy'], 'leaving out the last one ends picking');
  eq((await plan(page)).scenery.length, 3, 'nothing changed by cancelling');
  await page.click(sea);
  eq([(await bar()).sheet, await text(page, '#sheet-name')], [true, 'PXL_20261029_100700000.jpg'], 'a tap opens the sheet for one again');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('copy: every copy lands in its folder byte-identical, originals untouched, log and run details written', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openCamera(page);
  const before = await camTree(page);
  await sort(page);
  await page.click('.group[data-category="pets"] .ph');   // send the newest pet photo to other
  await page.click('#sheet-targets button[data-category="other"]');
  await run(page, '#btn-copy');
  eq(await screen(page), 'done', 'screen');
  const after = await camTree(page);
  eq(onlyRoot(after), onlyRoot(before), 'the camera folder itself is exactly as before');
  const want = { ...EXPECTED_PLAN, pets: ['PXL_20250101_120000000.jpg'] };
  for (const [c, names] of Object.entries(want)) {
    if (c === 'other') continue;
    eq(filesIn(after, c), names.slice().sort(), c + '/ holds exactly its photos');
    for (const n of names) eq(after[c + '/' + n], before[n], c + '/' + n + ' is byte-identical');
  }
  assert(!Object.keys(after).some((k) => k.startsWith('other/')), 'no other/ folder: those photos stay');
  const logs = filesIn(after, 'filter-logs');
  assert(logs.length === 1 && /^run-\d{6}-\d{6}\.json$/.test(logs[0]), 'one log: ' + logs.join(', '));
  const log = await readLog(page, logs[0]);
  eq([log.app, log.version, log.mode, log.folder], ['filter', VERSION, 'copy', 'Camera'], 'log header');
  eq(log.result, { copied: 9, skipped: 0, stayed: 4, stopped: null }, 'log result');
  eq(log.items.length, 9, 'one line per copy');
  eq(log.decisions.length, 13, 'every decision logged, copied or not');
  eq(log.decisions.find((x) => x.name === 'PXL_20261029_100900000.jpg'), { name: 'PXL_20261029_100900000.jpg', kind: 'photo', folder: 'other', suggested: 'pets', reason: 'golden retriever 0.40, pets 0.60' }, 'a changed decision');
  eq(log.items.find((x) => x.name === 'PXL_20261029_095200000.webm').kind, 'video', 'a copied video logged as one');
  const vd = log.decisions.find((x) => x.name === 'PXL_20261029_095100000.webm');
  eq([vd.kind, vd.folder, vd.frames.map((f) => f.category)], ['video', 'other', ['people', 'other', 'pets']], 'what each frame said is logged');
  eq(vd.frames.map((f) => f.sure), [true, true, true], 'each frame confirmed shown at its time');
  assert(vd.frames.every((f, i) => Math.abs(f.at - [0.1, 0.5, 0.9][i] * vd.frames[2].at / 0.9) < 0.01) && vd.frames[2].at > 1, 'frames at 10, 50 and 90 % of the length: ' + vd.frames.map((f) => f.at).join(', '));
  for (const it of log.items) {
    eq([it.ok, it.sha256, it.copySha256, it.from], [true, before[it.name], before[it.name], '.'], it.name + ' logged with its hashes');
    assert(want[it.to].includes(it.name), it.name + ' logged in the right folder');
  }
  const d = await rowsOf(page, '#done-rows');
  eq(d.Copied, '9 of 9, each read back and checked (size and SHA-256)', 'done: copied');
  eq([d['Already there'], d.Stayed, d['You changed'], d.Log], ['0', '4 in other, not copied', '1 of 13', 'filter-logs/' + logs[0]], 'done rows');
  assert(/^[\d.]+ s per photo, [\d.]+ s per video, closer look for 9 of 16 looks$/.test(d.Recognition), 'recognition row: ' + d.Recognition);
  eq(await text(page, '#done-title'), 'Done', 'title');
  eq([await page.evaluate(() => document.querySelector('#done-stamp').hidden), await text(page, '#done-stamp-word'), await text(page, '#done-stamp-line')], [false, 'Copied', 'checked 9'], 'the stamp: every copy checked');
  await page.click('#btn-details');
  await page.waitForSelector('#notice:not([hidden])');
  const clip = await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'));
  const lines = clip.split('\n');
  assert(new RegExp('^filter v' + VERSION.replace(/\./g, '\\.') + ' run \\d\\d/\\d\\d/\\d\\d \\d{4} hrs, 10 photos, 3 videos, [\\d.]+ s per photo, [\\d.]+ s per video, ').test(lines[0]), 'details header: ' + lines[0]);
  eq(lines.length, 14, 'a line per photo and video');
  assert(lines.some((l) => /^PXL_20261029_095100000\.webm ▸ other: frames disagree: people, other, pets \[frames: 0\.1 s people, 1 face, 0\.90; 0\.6 s other, nothing clear; 1\.\d s pets, dog 0\.80 \(seen\)\]$/.test(l)), 'a video line ends with each frame: ' + lines.filter((l) => /webm/.test(l)).join(' | '));
  assert(lines.includes('PXL_20261029_100900000.jpg ▸ other (filter said pets): golden retriever 0.40, pets 0.60'), 'changed photo line');
  assert(lines.includes('PXL_20261029_101000000.jpg ▸ people: 3 people, 0.70 (closer look)'), 'classroom line');
  assert(/, closer look for 9$/.test(lines[0]), 'closer look count in the header: ' + lines[0]);
  eq(await text(page, '#details-text'), clip, 'the same text on screen');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('run details can be copied from the review, before anything is copied', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openCamera(page);
  const before = await camTree(page);
  await sort(page);
  await page.click('.group[data-category="other"] .ph');
  await page.click('#sheet-targets button[data-category="food"]');
  await page.click('#btn-review-details');
  await page.waitForSelector('#notice:not([hidden])');
  const clip = await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'));
  const lines = clip.split('\n');
  assert(/^filter v[\d.]+ run \d\d\/\d\d\/\d\d \d{4} hrs, 10 photos, 3 videos, /.test(lines[0]), 'header: ' + lines[0]);
  eq(lines.length, 14, 'a line per photo and video');
  assert(lines.includes('PXL_20261029_100500000.jpg ▸ food (filter said other): nothing clear (best guess: hook 0.12; best person 0.89; a person fills the frame: a close-up, not counted)'), 'the change shows');
  eq(await text(page, '#review-details-text'), clip, 'the same text on the review screen');
  eq(await camTree(page), before, 'nothing written');
  await ctx.close();
});

test('a re-check includes photos already sorted, copies nothing, and says where each already is', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openCamera(page);
  await sort(page, 3);
  await run(page, '#btn-copy');
  await run(page, '#btn-again');
  eq(await page.evaluate(() => [document.querySelector('#newest').value, document.querySelector('#btn-sort').textContent]), ['3', 'Sort'], 'the 3 typed for the last run is kept');
  await page.check('#recheck');
  eq(await page.evaluate(() => [document.querySelector('#newest').value, document.querySelector('#btn-sort').textContent, document.querySelector('#btn-sort').disabled]),
    ['3', 'Re-check', false], 'ticking re-check keeps the number typed (Gary, 30/10/26)');
  await page.fill('#newest', '50');
  await page.uncheck('#recheck');
  eq(await page.evaluate(() => document.querySelector('#newest').value), '10', 'more than there are: shows the 10 not yet sorted (7 photos, 3 videos)');
  await page.check('#recheck');
  eq(await page.evaluate(() => document.querySelector('#newest').value), '13', 'a re-check counts all 13');
  const before = await camTree(page);
  await sort(page, 4);
  eq(Object.values(await plan(page)).flat().sort(), ['PXL_20261029_100700000.jpg', 'PXL_20261029_100800000.jpg', 'PXL_20261029_100900000.jpg', 'PXL_20261029_101000000.jpg'],
    'the 4 newest, the 3 copied ones included');
  const r = await page.evaluate(() => ({ copy: document.querySelector('#btn-copy').hidden, edge: document.querySelector('#bar-edge').textContent, cap: document.querySelector('#review-cap').textContent }));
  eq(r, { copy: true, edge: 're-check ▸ 4 photos ▸ nothing copied', cap: 'A re-check: nothing will be copied. Copy the run details to compare.' }, 'nothing can be copied');
  await page.click('#btn-review-details');
  await page.waitForSelector('#notice:not([hidden])');
  const lines = (await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))).split('\n');
  assert(/^filter v[\d.]+ re-check /.test(lines[0]), 'marked as a re-check: ' + lines[0]);
  assert(lines.includes('PXL_20261029_101000000.jpg ▸ people: 3 people, 0.70 (closer look) [already in people]'), 'where it already is');
  assert(lines.includes('PXL_20261029_100700000.jpg ▸ scenery: seashore 0.30, scenery 0.40'), 'not yet sorted: no mark');
  eq(await camTree(page), before, 'nothing written by a re-check');
  await page.click('#btn-restart'); await page.click('#btn-restart');
  await page.uncheck('#recheck');
  eq(await page.evaluate(() => document.querySelector('#newest').value), '4', 'switch off: the 4 typed for the re-check is kept');
  await page.fill('#newest', '2');
  await page.check('#recheck');
  eq(await page.evaluate(() => document.querySelector('#newest').value), '2', 'a smaller number typed is kept as it is');
  await ctx.close();
});

test('a second run skips what is already copied and takes the next newest', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await sort(page, 3);
  eq(Object.values(await plan(page)).flat().sort(), ['PXL_20261029_100800000.jpg', 'PXL_20261029_100900000.jpg', 'PXL_20261029_101000000.jpg'], 'the 3 newest');
  await run(page, '#btn-copy');
  await run(page, '#btn-again');
  const r = await rowsOf(page, '#setup-rows');
  eq([r.Photos, r.Videos, r['Already sorted'], r['Not yet sorted']], ['10', '3', '3', '10'], 'counts after the first run');
  await sort(page, 2);
  eq(Object.values(await plan(page)).flat().sort(), ['PXL_20261029_100600000.jpg', 'PXL_20261029_100700000.jpg'], 'the next 2 newest');
  await run(page, '#btn-copy');
  eq(filesIn(await camTree(page), 'filter-logs').length, 2, 'a log per run, none replaced');
  await ctx.close();
});

test('photos are decoded upright from their camera data', async () => {
  const { ctx, page } = await newApp();
  await page.evaluate(async () => {
    const fx = window.__fx, cam = await fx.dir('DCIM/Camera');
    window.__answers = {};
    const blue = await fx.picture(0, { w: 1600, h: 1200, flat: '#1030c0' });
    await fx.put(cam, 'PXL_20261029_120000000.jpg', await fx.withExif(blue, { orientation: 6 }));
    await fx.put(cam, 'PXL_20261029_110000000.jpg', await fx.withExif(blue, { orientation: 1 }));
    window.__pick = cam;
  });
  await run(page, '#btn-pick');
  await sort(page);
  const r = await page.evaluate(async () => {
    const out = {};
    for (const p of window.filter.state.plan) { const l = await window.__fx.look(p.thumb); out[p.name] = [l.w, l.h, l.centre[2] > 150]; }
    return out;
  });
  eq(r['PXL_20261029_120000000.jpg'], [150, 200, true], 'turned upright: portrait');
  eq(r['PXL_20261029_110000000.jpg'], [200, 150, true], 'left as it is');
  await ctx.close();
});

test('stop during recognition goes to review with the photos done so far', async () => {
  const { ctx, page } = await newApp();
  await page.evaluate(() => { window.filter.config.prefetch = 1; });
  await openCamera(page);
  await page.evaluate(() => {
    const seen = new Set();   // photos, not calls: the closer look asks the models again about the same photo
    window.filter.recog.override = (e) => { seen.add(e.name); if (seen.size === 3) window.filter.state.stopRequested = true; return window.__answers[e.name] || {}; };
  });
  await sort(page);
  eq(await screen(page), 'review', 'screen');
  eq(await page.evaluate(() => window.filter.state.plan.length), 3, 'three photos in the plan');
  await ctx.close();
});

test('models that fail to load send the run back to the folder, nothing changed', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  const before = await camTree(page);
  await page.evaluate(() => { window.filter.recog.load = () => Promise.reject(new Error('broken model')); });
  await sort(page);
  eq(await screen(page), 'setup', 'back on the folder screen');
  eq(await text(page, '#setup-note'), 'The models did not load: Error: broken model. Try again; nothing was changed.', 'says why');
  eq(await camTree(page), before, 'folder untouched');
  await ctx.close();
});

test('a bad copy stops the run: nothing after it is copied, the original is untouched, the log says why', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page, { pets: 'flip' });
  const before = await camTree(page);
  await sort(page);
  await run(page, '#btn-copy');
  eq(await text(page, '#done-title'), 'Stopped', 'title');
  eq(await page.evaluate(() => document.querySelector('#done-stamp').hidden), true, 'no stamp on a stopped run');
  eq(await text(page, '#done-note'), 'Stopped at PXL_20261029_100900000.jpg (compare): SHA-256 differs. The original is untouched. The faulty copy is in the folder beside it; nothing was deleted.', 'note');
  const after = await camTree(page);
  eq(onlyRoot(after), onlyRoot(before), 'camera folder as before');
  eq(Object.keys(after).filter((k) => /^(people|food|scenery|documents|screenshots)\/./.test(k)), ['people/PXL_20261029_101000000.jpg'], 'only the photo before the failure was copied');
  assert(after['pets/PXL_20261029_100900000.jpg'] && after['pets/PXL_20261029_100900000.jpg'] !== before['PXL_20261029_100900000.jpg'], 'the bad copy is there, different bytes');
  eq((await rowsOf(page, '#done-rows')).Copied, '1 of 10, each read back and checked (size and SHA-256)', 'copied count');
  const log = await readLog(page, filesIn(after, 'filter-logs')[0]);
  eq(log.result.stopped, 'PXL_20261029_100900000.jpg: SHA-256 differs', 'log says why');
  eq(log.items.map((i) => [i.name, i.ok]), [['PXL_20261029_101000000.jpg', true], ['PXL_20261029_100900000.jpg', false]], 'log lines');
  await ctx.close();
});

test('reopen: after a restart one tap on Allow brings the folder back', async () => {
  const { ctx, page } = await newApp({ persistent: true });
  await openCamera(page);
  await page.evaluate(() => localStorage.setItem('__askOnReopen', '1'));
  await page.reload(); await ready(page);
  const r = await page.evaluate(() => ({
    screen: window.filter.state.screen,
    allow: [document.querySelector('#btn-allow').hidden, document.querySelector('#btn-allow').textContent],
    pick: [document.querySelector('#btn-pick').textContent, document.querySelector('#btn-pick').classList.contains('btn-primary')],
    note: document.querySelector('#start-note').textContent,
    status: document.querySelector('#status').textContent,
  }));
  eq(r, { screen: 'start', allow: [false, 'Allow access to Camera'], pick: ['Pick another folder', false],
    note: 'Chrome asks again after every restart. One tap on Allow brings Camera back.', status: 'access needed' }, 'start screen asks once');
  await run(page, '#btn-allow');
  eq(await screen(page), 'setup', 'straight to the folder');
  eq((await rowsOf(page, '#setup-rows')).Photos, '10', 'folder read');
  await ctx.close();
});

test('reopen: when access is still there, the app opens straight on the folder', async () => {
  const { ctx, page } = await newApp({ persistent: true });
  await openCamera(page);
  await page.reload(); await ready(page);
  eq(await screen(page), 'setup', 'no tap needed');
  eq((await rowsOf(page, '#setup-rows')).Photos, '10', 'folder read');
  await ctx.close();
});

test('closing the picker changes nothing; no picker at all says so', async () => {
  const { ctx, page } = await newApp();
  await run(page, '#btn-pick');
  eq([await screen(page), await text(page, '#start-note')], ['start', ''], 'picker closed');
  await page.evaluate(() => localStorage.setItem('__noPicker', '1'));
  await page.reload(); await ready(page);
  await run(page, '#btn-pick');
  eq(await text(page, '#start-note'), 'This browser cannot open folders. Use Chrome on Android.', 'no picker');
  await ctx.close();
});

test('start over needs two taps', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await sort(page, 2);
  await page.click('#btn-restart');
  eq([await screen(page), await text(page, '#btn-restart')], ['review', 'Sure?'], 'one tap asks');
  await page.click('#btn-restart');
  eq([await screen(page), await page.evaluate(() => window.filter.state.plan.length)], ['setup', 0], 'two taps start over');
  await ctx.close();
});

/* ---------- App: move, Auto and undo (F4) ---------- */

// Files in filter's subfolders (not the log), as path -> SHA-256.
const sortedFiles = (tree) => Object.fromEntries(Object.entries(tree).filter(([k, v]) => k.includes('/') && v !== 'dir' && !k.startsWith('filter-logs/')));
const logsOf = (tree, prefix) => filesIn(tree, 'filter-logs').filter((n) => n.startsWith(prefix));
// An undo button needs two taps: the first only asks.
async function undoTwice(page, sel) {
  await page.click(sel);
  eq(await text(page, sel), 'Sure? Tap again to undo', 'the first tap only asks');
  await run(page, sel);
}
const MOVED = Object.entries(EXPECTED_PLAN).filter(([c]) => c !== 'other').flatMap(([c, ns]) => ns.map((n) => c + '/' + n)).sort();

test('setup: Review first or Auto; Auto is not remembered, and a re-check turns it off', async () => {
  const { ctx, page } = await newApp({ persistent: true });
  await openCamera(page);
  const look = () => page.evaluate(() => ({ review: document.querySelector('#run-review').getAttribute('aria-checked'), auto: document.querySelector('#run-auto').getAttribute('aria-checked'),
    autoOff: document.querySelector('#run-auto').disabled, sort: document.querySelector('#btn-sort').textContent, cap: document.querySelector('#copies-cap').textContent }));
  let s = await look();
  eq([s.review, s.auto, s.sort], ['true', 'false', 'Sort'], 'Review first to start with');
  eq(s.cap, 'Files go into subfolders here: people, pets, food, screenshots, documents, scenery, videos beside the photos. Files in "other" stay where they are. You check the plan first, then choose copy or move; a copy leaves every original where it is.', 'review caption');
  await page.click('#run-auto');
  s = await look();
  eq([s.review, s.auto, s.sort], ['false', 'true', 'Sort and move'], 'Auto chosen');
  eq(s.cap, 'Auto: each file is moved into subfolders here: people, pets, food, screenshots, documents, scenery, videos beside the photos straight away: copied, the copy checked byte for byte, and only then the original deleted. Files in "other" stay where they are. At the end you see what went where, and can undo the run.', 'auto caption');
  await page.check('#recheck');
  s = await look();
  eq([s.review, s.auto, s.autoOff, s.sort, s.cap], ['true', 'false', true, 'Re-check', 'A re-check copies and moves nothing.'], 'a re-check never moves');
  await page.uncheck('#recheck');
  eq((await look()).sort, 'Sort and move', 'Auto comes back with the switch off');
  await page.reload(); await ready(page);
  eq([(await look()).auto, (await look()).sort], ['false', 'Sort'], 'not remembered: Review first after a restart');
  eq((await rowsOf(page, '#setup-rows'))['Last run'], undefined, 'no run yet: no last run');
  await ctx.close();
});

test('review: a move puts each file in its folder byte-identical and deletes the original; undo puts everything back', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openCamera(page);
  const before = await camTree(page);
  await sort(page);
  const bar = () => page.evaluate(() => [document.querySelector('#btn-copy').textContent, document.querySelector('#do-copy').getAttribute('aria-checked'), document.querySelector('#review-cap').textContent]);
  eq((await bar()).slice(0, 2), ['Copy 10', 'true'], 'copy is the default');
  await page.click('#do-move');
  eq(await bar(), ['Move 10', 'false', 'Tap a picture to send it to another folder; press and hold to pick several. Nothing is moved until you tap Move: each file is copied, the copy checked byte for byte, and only then the original deleted.'], 'move chosen');
  eq(await text(page, '.group[data-category="other"] .note-stay'), 'stay here, not moved', 'other stays');
  await run(page, '#btn-copy');
  eq([await screen(page), await text(page, '#done-title')], ['done', 'Done'], 'done');
  const after = await camTree(page);
  for (const k of MOVED) eq(after[k], before[k.split('/')[1]], k + ' byte-identical to the original');
  eq(Object.keys(sortedFiles(after)).sort(), MOVED, 'nothing else in the folders');
  const left = Object.keys(onlyRoot(after)).sort();
  eq(left, ['.trashed-1767225600-PXL_20261001_090000000.jpg', 'PXL_20261029_095000000.mp4', 'PXL_20261029_095100000.webm', 'PXL_20261029_100500000.jpg', 'notes.txt'], 'only "other" and what is not a photo stay');
  for (const n of left) eq(after[n], before[n], n + ' untouched');
  const runs = logsOf(after, 'run-');
  eq(runs.length, 1, 'one run log');
  const log = await readLog(page, runs[0]);
  eq([log.mode, log.run, log.result], ['move', 'review', { moved: 10, skipped: 0, stayed: 3, stopped: null }], 'log header and result');
  for (const it of log.items) {
    eq([it.ok, it.moved, it.copyMade, it.deletedBy, it.gone, it.sha256, it.copySha256], [true, true, true, 'handle', true, before[it.name], before[it.name]], it.name + ' logged as moved, checked and gone');
    assert(typeof it.ms.delete === 'number', it.name + ': delete time logged');
  }
  const d = await rowsOf(page, '#done-rows');
  eq(d.Moved, '10 of 10, each copy read back and checked (size and SHA-256) before its original was deleted', 'moved row');
  assert(/^[\d.]+ s per original, through its own handle$/.test(d.Deleting), 'deleting row: ' + d.Deleting);
  assert(/^checked by 1 fresh listing of Camera, [\d.]+ s each$/.test(d.Gone), 'gone row: ' + d.Gone);
  eq([d.Stayed, d['Already there'], d['You changed']], ['3 in other, not moved', '0', '0 of 13'], 'other rows');
  eq(await page.evaluate(() => [...document.querySelectorAll('#done-groups .group')].map((g) => g.dataset.category + ' ' + g.querySelectorAll('.ph').length)),
    ['people 3', 'pets 2', 'food 1', 'screenshots 2', 'documents 1', 'scenery 1', 'other 3'], 'what went where, as grids');
  await page.click('#done-groups .group[data-category="pets"] .ph');
  eq([await page.evaluate(() => document.querySelector('#sheet-targets').hidden), await text(page, '#sheet-cancel')], [true, 'Close'], 'a tap only shows why');
  assert(/^moved to pets\. filter said pets: /.test(await text(page, '#sheet-why')), 'why: ' + await text(page, '#sheet-why'));
  await page.click('#sheet-cancel');
  // Undo puts everything back as it was.
  await undoTwice(page, '#btn-undo');
  eq(await text(page, '#done-title'), 'Undone', 'undone');
  eq([await page.evaluate(() => document.querySelector('#done-stamp').hidden), await text(page, '#done-stamp-word')], [false, 'Returned'], 'undo stamped returned');
  const undone = await camTree(page);
  eq(onlyRoot(undone), onlyRoot(before), 'the camera folder exactly as before');
  eq(sortedFiles(undone), {}, 'the folders are empty again');
  const u = await rowsOf(page, '#done-rows');
  eq([u['Moved back'].split(',')[0], u['Copies removed'].split(',')[0], u['Kept both'], u['Nothing to do'], u.Missing], ['10', '0', '0', '0', '0'], 'undo rows');
  const ulog = await readLog(page, logsOf(undone, 'undo-')[0]);
  eq([ulog.mode, ulog.undoes, ulog.result], ['undo', 'filter-logs/' + runs[0], { movedBack: 10, copiesRemoved: 0, kept: 0, nothing: 0, missing: 0, stopped: null }], 'undo log');
  assert(ulog.items.every((x) => x.action === 'move back' && x.ok && x.gone === true && x.sha256 === before[x.name]), 'each moved back, checked, gone from its folder');
  eq(await page.evaluate(() => document.querySelector('#btn-undo').hidden), true, 'no undo of an undo');
  await page.click('#btn-details');
  await page.waitForSelector('#notice:not([hidden])');
  const lines = (await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))).split('\n');
  assert(/^filter v[\d.]+ undo \d\d\/\d\d\/\d\d \d{4} hrs of filter-logs\/run-[\d-]+\.json, 10 files$/.test(lines[0]), 'undo details header: ' + lines[0]);
  assert(lines.includes('PXL_20261029_100900000.jpg ▸ moved back from pets'), 'a line per file');
  // The run it undid stays the last run, with nothing left to undo.
  await run(page, '#btn-again');
  assert(/, moved 10; nothing to undo$/.test((await rowsOf(page, '#setup-rows'))['Last run']), 'last run row: ' + (await rowsOf(page, '#setup-rows'))['Last run']);
  eq(await page.evaluate(() => document.querySelector('#btn-undo-last').hidden), true, 'no undo button');
  eq((await rowsOf(page, '#setup-rows'))['Not yet sorted'], '13', 'all 13 can be sorted again');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('auto: sorts and moves straight away, "other" stays, ends on what went where; undo after a restart from the folder screen', async () => {
  const { ctx, page } = await newApp({ persistent: true });
  await openCamera(page);
  const before = await camTree(page);
  await page.click('#run-auto');
  await sort(page);
  eq([await screen(page), await text(page, '#done-title')], ['done', 'Done'], 'straight to done: no review');
  const after = await camTree(page);
  eq(Object.keys(sortedFiles(after)).sort(), MOVED, 'each file moved into its folder');
  for (const k of MOVED) eq(after[k], before[k.split('/')[1]], k + ' byte-identical');
  const log = await readLog(page, logsOf(after, 'run-')[0]);
  eq([log.mode, log.run, log.result.moved, log.result.stayed], ['move', 'auto', 10, 3], 'logged as an Auto move');
  const d = await rowsOf(page, '#done-rows');
  eq([d.Moved.split(',')[0], d['You changed']], ['10 of 10', undefined], 'nothing changed by hand in Auto');
  eq(await page.evaluate(() => document.querySelectorAll('#done-groups .ph').length), 13, 'every file shown');
  assert(/^filter v[\d.]+ auto run /.test(await text(page, '#details-text')), 'details say auto');
  // After a restart, the folder screen offers to undo the last run.
  await page.reload(); await ready(page);
  eq(await screen(page), 'setup', 'reopened on the folder');
  const r = await rowsOf(page, '#setup-rows');
  assert(/^\d\d\/\d\d\/\d\d \d{4} hrs, moved 10 \(auto\); 10 to undo$/.test(r['Last run']), 'last run row: ' + r['Last run']);
  eq(await page.evaluate(() => [document.querySelector('#btn-undo-last').hidden, document.querySelector('#btn-undo-last').textContent]), [false, 'Undo last run: 10 files'], 'undo offered');
  await undoTwice(page, '#btn-undo-last');
  eq(await text(page, '#done-title'), 'Undone', 'undone');
  const undone = await camTree(page);
  eq([onlyRoot(undone), sortedFiles(undone)], [onlyRoot(before), {}], 'everything back as it was');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('undo of a copy run removes only copies identical to their original; a changed copy is kept, gone ones reported', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  const before = await camTree(page);
  await sort(page);
  await run(page, '#btn-copy');
  // Since the run: a copy edited, a copy deleted, and a photo deleted from both places.
  await page.evaluate(async () => {
    const fx = window.__fx, cam = await fx.dir('DCIM/Camera');
    await fx.put(await cam.getDirectoryHandle('pets'), 'PXL_20261029_100900000.jpg', fx.noise(2000, 3));
    await (await cam.getDirectoryHandle('food')).removeEntry('PXL_20261029_100800000.jpg');
    await (await cam.getDirectoryHandle('scenery')).removeEntry('PXL_20261029_100700000.jpg');
    await cam.removeEntry('PXL_20261029_100700000.jpg');
  });
  await run(page, '#btn-again');
  eq(await text(page, '#btn-undo-last'), 'Undo last run: 8 files', 'what is left in the folders');
  await undoTwice(page, '#btn-undo-last');
  const u = await rowsOf(page, '#done-rows');
  eq([u['Moved back'].split(',')[0], u['Copies removed'], u['Kept both'], u['Nothing to do'], u.Missing],
    ['0', '7, each byte-identical to its original', '1: the copy differs from the original, see the run details', '1', '1: in neither place, see the run details'], 'undo rows');
  const after = await camTree(page);
  eq(Object.keys(sortedFiles(after)), ['pets/PXL_20261029_100900000.jpg'], 'only the changed copy is left');
  const root = onlyRoot(before); delete root['PXL_20261029_100700000.jpg'];
  eq(onlyRoot(after), root, 'every original untouched');
  const lines = (await text(page, '#details-text')).split('\n');
  assert(lines.includes('PXL_20261029_100900000.jpg ▸ kept both: the copy differs from the original (size) (in pets)'), 'the changed copy: ' + lines.join(' | '));
  assert(lines.includes('PXL_20261029_100800000.jpg ▸ nothing to do'), 'the deleted copy');
  assert(lines.includes('PXL_20261029_100700000.jpg ▸ missing: in neither scenery nor the picked folder'), 'gone from both');
  assert(lines.includes('PXL_20261029_101000000.jpg ▸ copy removed from people (identical to the original)'), 'an identical copy');
  await run(page, '#btn-again');
  eq(await text(page, '#btn-undo-last'), 'Undo last run: 1 file', 'the kept copy is still there to look at');
  await ctx.close();
});

test('a bad copy in a move stops the run: its original stays, nothing after it moves, undo takes back the rest', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page, { pets: 'flip' });
  const before = await camTree(page);
  await sort(page);
  await page.click('#do-move');
  await run(page, '#btn-copy');
  eq(await text(page, '#done-title'), 'Stopped', 'stopped');
  eq(await text(page, '#done-note'), 'Stopped at PXL_20261029_100900000.jpg (compare): SHA-256 differs. The original is untouched. The faulty copy is in the folder beside it; nothing was deleted.', 'note');
  const after = await camTree(page);
  eq(Object.keys(sortedFiles(after)).sort(), ['people/PXL_20261029_101000000.jpg', 'pets/PXL_20261029_100900000.jpg'], 'the first moved, the faulty copy made');
  eq(after['PXL_20261029_101000000.jpg'], undefined, 'the first original is gone');
  eq(after['PXL_20261029_100900000.jpg'], before['PXL_20261029_100900000.jpg'], 'the original of the bad copy is untouched');
  for (const n of Object.keys(onlyRoot(before)).filter((k) => k !== 'PXL_20261029_101000000.jpg')) eq(after[n], before[n], n + ' untouched');
  eq(await page.evaluate(() => [...document.querySelectorAll('#done-groups .group')].map((g) => g.dataset.category + ' ' + g.querySelectorAll('.ph').length)),
    ['people 1', 'other 3', '(not done) 9'], 'what was done, and what was not');
  await undoTwice(page, '#btn-undo');
  const u = await rowsOf(page, '#done-rows');
  eq([u['Moved back'].split(',')[0], u['Kept both'].split(':')[0]], ['1', '1'], 'one back, the faulty copy kept to look at');
  const undone = await camTree(page);
  eq(onlyRoot(undone), onlyRoot(before), 'the camera folder as before');
  eq(Object.keys(sortedFiles(undone)), ['pets/PXL_20261029_100900000.jpg'], 'the faulty copy stays beside its original');
  await ctx.close();
});

test('an original still listed after its delete stops the move at the next check; nothing is lost', async () => {
  const { ctx, page } = await newApp();
  await page.evaluate(() => { window.filter.config.goneEvery = 2; });
  await openCamera(page, null, 'keepOriginals');
  const before = await camTree(page);
  await sort(page);
  await page.click('#do-move');
  await run(page, '#btn-copy');
  eq(await text(page, '#done-title'), 'Stopped', 'stopped');
  eq(await text(page, '#done-note'), 'Stopped: PXL_20261029_101000000.jpg is still listed after its delete. Its copy was checked byte for byte first, so nothing is lost; both are kept.', 'note');
  const after = await camTree(page);
  eq(onlyRoot(after), onlyRoot(before), 'every original still there');
  eq(Object.keys(sortedFiles(after)).sort(), ['people/PXL_20261029_101000000.jpg', 'pets/PXL_20261029_100900000.jpg'], 'two moves, then the check stopped it');
  const log = await readLog(page, logsOf(after, 'run-')[0]);
  eq(log.items.map((x) => x.gone), [false, false], 'the log says neither is gone');
  assert(/still listed after its delete/.test(log.result.stopped), 'log result: ' + log.result.stopped);
  await ctx.close();
});

test('a move is not started when its log cannot be written', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await page.evaluate(async () => { await window.__fx.put(await window.__fx.dir('DCIM/Camera'), 'filter-logs', new Uint8Array(3)); });   // a file in the way of the folder
  const before = await camTree(page);
  await sort(page);
  await page.click('#do-move');
  await run(page, '#btn-copy');
  eq(await text(page, '#done-title'), 'Stopped', 'stopped');
  assert(/^Stopped at \(the log\) \(writing the log\): TypeMismatchError: .*; nothing was moved\. The original is untouched\.$/.test(await text(page, '#done-note')), 'note: ' + await text(page, '#done-note'));
  eq(await camTree(page), before, 'nothing moved, nothing made');
  eq(await page.evaluate(() => document.querySelector('#btn-undo').hidden), true, 'nothing to undo');
  await ctx.close();
});

test('stop during a move: the rest stay where they are, the log is saved as the run goes, undo takes back what was done', async () => {
  const { ctx, page } = await newApp();
  await page.evaluate(() => { window.filter.config.logEvery = 1; });
  await openCamera(page);
  const before = await camTree(page);
  await sort(page);
  // Before each move, what the log on the phone already holds; after the third, Stop.
  await page.evaluate(() => {
    const core = window.filter.core, move = core.safeMove;
    window.__logSeen = [];
    core.safeMove = async (...a) => {
      const dir = await (await window.__fx.dir('DCIM/Camera')).getDirectoryHandle('filter-logs');
      for await (const h of dir.values()) window.__logSeen.push(JSON.parse(await (await h.getFile()).text()).items.length);
      const r = await move(...a);
      if (window.__logSeen.length === 3) document.querySelector('#btn-stop-copy').click();
      return r;
    };
  });
  await page.click('#do-move');
  await run(page, '#btn-copy');
  eq(await page.evaluate(() => window.__logSeen), [0, 1, 2], 'the log is on the phone before the first move, and grows with each');
  eq([await text(page, '#done-title'), await text(page, '#done-note')], ['Stopped by you', 'Stopped after 3 files. The rest are where they were.'], 'stopped by Gary');
  const after = await camTree(page);
  eq(Object.keys(sortedFiles(after)).length, 3, 'three moved');
  const log = await readLog(page, logsOf(after, 'run-')[0]);
  eq([log.items.length, log.result.moved, log.result.stopped], [3, 3, 'stopped by you'], 'the log has what was done');
  assert(log.items.every((x) => x.gone === true), 'the three checked gone at the end');
  await undoTwice(page, '#btn-undo');
  eq(onlyRoot(await camTree(page)), onlyRoot(before), 'back as before');
  await ctx.close();
});

test('auto stopped during recognition shows the plan instead, nothing moved', async () => {
  const { ctx, page } = await newApp();
  await page.evaluate(() => { window.filter.config.prefetch = 1; });
  await openCamera(page);
  const before = await camTree(page);
  await page.evaluate(() => {
    const seen = new Set();
    window.filter.recog.override = (e) => { seen.add(e.name); if (seen.size === 3) window.filter.state.stopRequested = true; return window.__answers[e.name] || {}; };
  });
  await page.click('#run-auto');
  await sort(page);
  eq(await screen(page), 'review', 'the plan, not the done screen');
  eq(await page.evaluate(() => [document.querySelector('#btn-copy').textContent, document.querySelector('#do-move').getAttribute('aria-checked')]), ['Move 3', 'true'], 'move still chosen');
  assert((await text(page, '#review-cap')).startsWith('Auto stopped before moving anything. '), 'says so');
  eq(await camTree(page), before, 'nothing moved');
  await ctx.close();
});

/* ---------- App: by example (F2) ---------- */

// Seed the camera folder with Gary's example folders and pick it. The stand-in
// embedder works from each picture's pixels (its colour), unless a test gives a
// photo its numbers outright.
// opts.sorted: earlier runs copied photos into filter's folders, [[folder, name]].
// opts.broken: an unreadable example in red/.
async function openExamples(page, opts = {}) {
  await page.evaluate(async (opts) => {
    const fx = window.__fx, cam = await fx.exampleCamera();
    for (const [dir, name] of opts.sorted || []) await fx.put(await cam.getDirectoryHandle(dir, { create: true }), name, await (await cam.getFileHandle(name)).getFile());
    if (opts.broken) await fx.put(await (await fx.dir('DCIM/Camera/filter-examples')).getDirectoryHandle('red'), 'broken.jpg', fx.noise(4000, 9));
    window.__pick = cam;
    window.filter.recog.override = (e, bmp) => (window.__answers[e.name] && window.__answers[e.name].vec ? window.__answers[e.name] : { vec: window.__fx.colourVec(bmp) });
  }, opts);
  await run(page, '#btn-pick');
}
// By example, with the bar at 0.40 so magenta (0.50 to red and to blue) is decided
// by the gap alone, whatever the JPEG does to its last digit, and the bar shown in
// the details differs from the phone's.
async function sortByExample(page, n) {
  await page.click('#by-example');
  await page.evaluate(() => { window.filter.RULES.minSim = 0.4; });
  await sort(page, n);
}
const EXAMPLE_PLAN = {
  red: ['PXL_20261030_100600000.jpg', 'PXL_20261030_100100000.jpg'],
  green: ['PXL_20261030_100500000.jpg'],
  'blue sky': ['PXL_20261030_100400000.jpg'],
  unsure: ['PXL_20261030_100300000.jpg', 'PXL_20261030_100200000.jpg'],
};
const examplesOnly = (tree) => Object.fromEntries(Object.entries(tree).filter(([k]) => k.startsWith('filter-examples/')));

test('setup: example folders are read from filter-examples, odd ones listed as not used, the mode is remembered', async () => {
  const { ctx, page } = await newApp({ persistent: true });
  await openExamples(page);
  const r = await rowsOf(page, '#setup-rows');
  eq([r.Photos, r['Already sorted'], r['Not yet sorted']], ['6', '0', '6'], 'counts: example photos are not counted as camera photos');
  eq(r.Examples, 'blue sky 3, green 2, red 4 (3 each is best); not used: Unsure: a name filter keeps for itself, empty: no photos or videos', 'examples row');
  const seg = () => page.evaluate(() => ({
    desc: document.querySelector('#by-description').getAttribute('aria-checked'), ex: document.querySelector('#by-example').getAttribute('aria-checked'),
    exOff: document.querySelector('#by-example').disabled, by: document.querySelector('#by-cap').textContent, copies: document.querySelector('#copies-cap').textContent,
    watch: [...document.querySelectorAll('#setup-rows .r')].find((x) => x.children[0].textContent === 'Examples').children[1].className,
    small: [...document.querySelectorAll('button')].filter((b) => b.offsetParent && (b.offsetWidth < 44 || b.offsetHeight < 44)).map((b) => b.id || b.textContent),
  }));
  let s = await seg();
  eq([s.desc, s.ex, s.exOff, s.watch, s.small], ['true', 'false', false, 'v watch', []], 'by description first; by example offered; examples flagged; tap targets');
  await page.fill('#newest', '4');
  await page.click('#by-example');
  s = await seg();
  eq([s.desc, s.ex], ['false', 'true'], 'by example chosen');
  eq(await page.evaluate(() => document.querySelector('#newest').value), '4', 'the number typed is kept when the mode changes');
  eq(s.by, 'Each photo is compared with your example photos in filter-examples/, each video with your example videos, and goes to the closest folder, or stays as unsure. Videos are left out: no example folder has videos.', 'caption');
  eq(s.copies, 'Files go into subfolders here named like your example folders: blue sky, green, red. Unsure files stay where they are. You check the plan first, then choose copy or move; a copy leaves every original where it is.', 'where files go');
  eq(await page.evaluate(() => window.filter.state.examples.map((f) => [f.name, f.files.map((x) => x.name)])),
    [['blue sky', ['bluesky_1.jpg', 'bluesky_2.jpg', 'bluesky_3.jpg']], ['green', ['green_1.jpg', 'green_2.jpg']],
      ['red', ['PXL_20261030_100100000.jpg', 'red_1.jpg', 'red_2.jpg', 'red_3.jpg']]], 'example files, in name order');
  // Remembered after a restart; a folder with no examples falls back to by description.
  await page.reload(); await ready(page);
  eq(await page.evaluate(() => window.filter.state.by), 'example', 'remembered');
  await page.evaluate(async () => {
    const d = await window.__fx.dir('DCIM/Plain');
    await window.__fx.put(d, 'PXL_20261030_090000000.jpg', await window.__fx.picture(1));
    window.__pick = d;
  });
  await run(page, '#btn-change');
  s = await seg();
  eq([s.desc, s.ex, s.exOff], ['true', 'false', true], 'no examples here: by description, by example off');
  eq(s.by, 'Each photo goes to the folder filter knows that fits what is in it; each video by three of its frames. By example needs a filter-examples/ folder here.', 'says why');
  eq((await rowsOf(page, '#setup-rows')).Examples, 'none: make filter-examples/ here, with a folder of 3 photos and 3 videos for each kind', 'how to make examples');
  eq(await page.evaluate(() => window.filter.state.by), 'example', 'the choice is kept for a folder that has examples');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('by example: each photo goes to the folder of its closest example, unsure when torn or like nothing, least sure first', async () => {
  const { ctx, page } = await newApp();
  await openExamples(page);
  await page.evaluate(() => {
    window.__calls = [];
    const o = window.filter.recog.override;
    window.filter.recog.override = (e, b) => { window.__calls.push(e.name); return o(e, b); };
    window.filter.recog.load = () => Promise.reject(new Error('by example must not load the F1 models'));
    window.filter.recog.analyse = () => { throw new Error('by example must not use the F1 models'); };
  });
  await sortByExample(page);
  eq(await screen(page), 'review', 'screen');
  eq(sortPlan(await plan(page)), sortPlan(EXAMPLE_PLAN), 'plan');
  const calls = await page.evaluate(() => window.__calls);
  eq(calls.length, 15, 'the embedder saw 9 examples (none from Unsure or loose files) and 6 photos');
  const r = await page.evaluate(() => ({
    heads: [...document.querySelectorAll('.group-head')].map((h) => h.textContent),
    unsure: [...document.querySelectorAll('.group[data-category="unsure"] .ph')].map((b) => window.filter.state.plan[b.dataset.index].name),
    copy: document.querySelector('#btn-copy').textContent,
    edge: document.querySelector('#bar-edge').textContent,
    items: Object.fromEntries(window.filter.state.plan.map((p) => [p.name, { reason: p.reason, best: p.best, next: p.next }])),
  }));
  eq(r.heads, ['blue sky ▸ 1', 'green ▸ 1', 'red ▸ 2', 'unsure ▸ 2stay here, not copied'], 'a group per example folder, then unsure');
  eq(r.unsure, ['PXL_20261030_100200000.jpg', 'PXL_20261030_100300000.jpg'], 'least sure first (newest first would be the other way)');
  eq([r.copy, r.edge], ['Copy 4', '6 photos ▸ 2 stay'], 'copy button and film edge');
  const it = r.items;
  assert(/^red 1\.00 \(like [\w.]+\), next (green|blue sky) -0\.(49|50|51)$/.test(it['PXL_20261030_100600000.jpg'].reason), 'a red: ' + it['PXL_20261030_100600000.jpg'].reason);
  assert(/^green 1\.00 \(like green_[12]\.jpg\), next (red|blue sky) -0\.(49|50|51)$/.test(it['PXL_20261030_100500000.jpg'].reason), 'a green: ' + it['PXL_20261030_100500000.jpg'].reason);
  assert(/^blue sky 1\.00 \(like bluesky_[123]\.jpg\), next (red|green) -0\.(49|50|51)$/.test(it['PXL_20261030_100400000.jpg'].reason), 'a blue: ' + it['PXL_20261030_100400000.jpg'].reason);
  const m = it['PXL_20261030_100300000.jpg'];
  assert(/^too close to call: (red|blue sky) 0\.(49|50|51) \(like [\w.]+\), next (red|blue sky) 0\.(49|50|51)$/.test(m.reason), 'magenta: ' + m.reason);
  assert(Math.abs(m.best.score - 0.5) < 0.02 && Math.abs(m.next.score - 0.5) < 0.02 && m.best.folder !== m.next.folder, 'magenta scores 0.50 to red and to blue');
  assert(/^nothing close: (red|green|blue sky) -?0\.00 \(like [\w.]+\), next (red|green|blue sky) -?0\.00$/.test(it['PXL_20261030_100200000.jpg'].reason), 'no colour: ' + it['PXL_20261030_100200000.jpg'].reason);
  const own = it['PXL_20261030_100100000.jpg'];
  assert(own.best.folder === 'red' && own.best.score > 0.9999, 'a photo that is itself an example scores 1.00: ' + JSON.stringify(own.best));
  await page.click('.group[data-category="unsure"] .ph[data-index="3"]');
  const sheet = await page.evaluate(() => ({
    why: document.querySelector('#sheet-why').textContent,
    targets: [...document.querySelectorAll('#sheet-targets button')].map((b) => b.textContent),
    pressed: [...document.querySelectorAll('#sheet-targets button')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.category),
  }));
  eq(sheet.targets, ['blue sky', 'green', 'red', 'unsure (stays)'], 'the example folders are offered');
  eq(sheet.pressed, ['unsure'], 'current folder marked');
  assert(sheet.why.startsWith('filter said unsure: too close to call: '), 'why: ' + sheet.why);
  await page.click('#sheet-targets button[data-category="red"]');
  eq((await plan(page)).red.length, 3, 'sent to red');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('by example: copies land in folders named like the examples, unsure stays, filter-examples untouched, log and details give the numbers', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openExamples(page);
  const before = await camTree(page);
  await sortByExample(page);
  await page.click('.group[data-category="unsure"] .ph[data-index="3"]');      // magenta, torn: Gary says blue sky
  await page.click('#sheet-targets button[data-category="blue sky"]');
  await run(page, '#btn-copy');
  eq(await screen(page), 'done', 'screen');
  const after = await camTree(page);
  eq(onlyRoot(after), onlyRoot(before), 'the camera folder itself is exactly as before');
  eq(examplesOnly(after), examplesOnly(before), 'filter-examples exactly as before');
  const want = { red: EXAMPLE_PLAN.red, green: EXAMPLE_PLAN.green, 'blue sky': ['PXL_20261030_100400000.jpg', 'PXL_20261030_100300000.jpg'] };
  for (const [c, names] of Object.entries(want)) {
    eq(filesIn(after, c), names.slice().sort(), c + '/ holds exactly its photos');
    for (const n of names) eq(after[c + '/' + n], before[n], c + '/' + n + ' is byte-identical');
  }
  assert(!Object.keys(after).some((k) => k.startsWith('unsure/')), 'no unsure/ folder: those photos stay');
  const logs = filesIn(after, 'filter-logs');
  eq(logs.length, 1, 'one log');
  const log = await readLog(page, logs[0]);
  eq([log.mode, log.by, log.version], ['copy', 'example', VERSION], 'log header');
  eq(log.result, { copied: 5, skipped: 0, stayed: 1, stopped: null }, 'log result');
  eq(log.examples, [{ folder: 'blue sky', photos: ['bluesky_1.jpg', 'bluesky_2.jpg', 'bluesky_3.jpg'], videos: [], failed: [] }, { folder: 'green', photos: ['green_1.jpg', 'green_2.jpg'], videos: [], failed: [] },
    { folder: 'red', photos: ['PXL_20261030_100100000.jpg', 'red_1.jpg', 'red_2.jpg', 'red_3.jpg'], videos: [], failed: [] }], 'the examples used');
  const dm = log.decisions.find((x) => x.name === 'PXL_20261030_100300000.jpg');
  eq([dm.folder, dm.suggested], ['blue sky', 'unsure'], 'the changed decision');
  assert(log.decisions.every((x) => x.best && typeof x.best.score === 'number' && x.next && typeof x.next.score === 'number'), 'best and runner-up logged for every photo');
  for (const i of log.items) eq([i.ok, i.sha256, i.copySha256], [true, before[i.name], before[i.name]], i.name + ' logged with its hashes');
  const d = await rowsOf(page, '#done-rows');
  eq([d.Copied, d.Stayed], ['5 of 5, each read back and checked (size and SHA-256)', '1 in unsure, not copied'], 'done rows');
  assert(/ per photo, by example$/.test(d.Recognition), 'recognition row: ' + d.Recognition);
  await page.click('#btn-details');
  await page.waitForSelector('#notice:not([hidden])');
  const lines = (await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))).split('\n');
  assert(new RegExp('^filter v' + VERSION.replace(/\./g, '\\.') + ' run by example \\d\\d/\\d\\d/\\d\\d \\d{4} hrs, 6 photos, [\\d.]+ s per photo, examples blue sky 3, green 2, red 4, bars 0\\.40 and gap 0\\.05$').test(lines[0]), 'header: ' + lines[0]);
  eq(lines.length, 7, 'a line per photo');
  assert(lines.some((l) => /^PXL_20261030_100300000\.jpg ▸ blue sky \(filter said unsure\): too close to call: (red|blue sky) 0\.(49|50|51) .*, next (red|blue sky) 0\.(49|50|51)$/.test(l)), 'changed photo with both numbers');
  assert(lines.some((l) => /^PXL_20261030_100100000\.jpg ▸ red: red 1\.00 \(like PXL_20261030_100100000\.jpg\), next .* \[example of red\]$/.test(l)), 'an example photo is tagged: ' + lines.join(' | '));
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('by example: photos copied by either mode count as sorted; a re-check takes them too and says where each is', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  // Earlier runs: the green photo was copied to people (by description), the newest red one to red (by example).
  await openExamples(page, { sorted: [['people', 'PXL_20261030_100500000.jpg'], ['red', 'PXL_20261030_100600000.jpg']] });
  const r = await rowsOf(page, '#setup-rows');
  eq([r.Photos, r['Already sorted'], r['Not yet sorted']], ['6', '2', '4'], 'one set for both modes');
  await sortByExample(page);
  eq(Object.values(await plan(page)).flat().sort(), ['PXL_20261030_100100000.jpg', 'PXL_20261030_100200000.jpg', 'PXL_20261030_100300000.jpg', 'PXL_20261030_100400000.jpg'], 'the 4 not yet sorted');
  await page.click('#btn-restart'); await page.click('#btn-restart');
  await page.check('#recheck');
  const before = await camTree(page);
  await sort(page);
  eq(Object.values(await plan(page)).flat().length, 6, 'a re-check takes all 6');
  await page.click('#btn-review-details');
  await page.waitForSelector('#notice:not([hidden])');
  const lines = (await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))).split('\n');
  assert(/^filter v[\d.]+ re-check by example /.test(lines[0]), 'header: ' + lines[0]);
  assert(lines.some((l) => /^PXL_20261030_100500000\.jpg ▸ green: .* \[already in people\]$/.test(l)), 'already in people');
  assert(lines.some((l) => /^PXL_20261030_100600000\.jpg ▸ red: .* \[already in red\]$/.test(l)), 'already in red');
  eq(await page.evaluate(() => document.querySelector('#btn-copy').hidden), true, 'nothing can be copied');
  eq(await camTree(page), before, 'nothing written by a re-check');
  await ctx.close();
});

test('by example: an example that cannot be read is left out and reported; an embedder that fails to load changes nothing', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openExamples(page, { broken: true });
  const before = await camTree(page);
  await page.click('#by-example');
  await page.evaluate(() => { window.filter.recog.loadEmbedder = () => Promise.reject(new Error('broken model')); });
  await sort(page);
  eq(await screen(page), 'setup', 'back on the folder screen');
  eq(await text(page, '#setup-note'), 'The models did not load: Error: broken model. Try again; nothing was changed.', 'says why');
  eq(await camTree(page), before, 'folder untouched');
  await page.evaluate(() => { window.filter.recog.loadEmbedder = () => Promise.resolve(null); window.filter.RULES.minSim = 0.4; });
  await sort(page);
  eq(sortPlan(await plan(page)), sortPlan(EXAMPLE_PLAN), 'the other examples still decide');
  eq(await page.evaluate(() => window.filter.state.exampleUse.find((u) => u.folder === 'red').photos.length), 4, 'red still has 4 examples');
  const lines = (await page.evaluate(() => window.filter.runDetails())).split('\n');
  assert(/examples blue sky 3, green 2, red 4,/.test(lines[0]), 'header counts the examples used: ' + lines[0]);
  assert(/^example not used: red\/broken\.jpg: /.test(lines[lines.length - 1]), 'reported: ' + lines[lines.length - 1]);
  await ctx.close();
});

test('by example: a video is compared with the example videos only, its frames averaged; a folder with no example videos takes none', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  const clips = { rrr: await clipBytes(page, [RED, RED, RED]), ggg: await clipBytes(page, [GREEN, GREEN, GREEN]),
    rbb: await clipBytes(page, [RED, BLUE, BLUE]), bbb: await clipBytes(page, [BLUE, BLUE, BLUE]) };
  // The camera's videos, while no example folder has a video yet.
  await page.evaluate(async (clips) => {
    const fx = window.__fx, cam = await fx.exampleCamera();
    await fx.put(cam, 'PXL_20261030_090300000.webm', fx.unb64(clips.rrr));   // red all through: red 1.00
    await fx.put(cam, 'PXL_20261030_090200000.webm', fx.unb64(clips.rbb));   // a third red, two thirds blue: averaged, blue sky 0.87, red 0.00
    await fx.put(cam, 'PXL_20261030_090100000.webm', fx.unb64(clips.ggg));   // green, but green has no example videos: like nothing
    window.__pick = cam;
    window.filter.recog.override = (e, bmp) => (window.__answers[e.name] && window.__answers[e.name].vec ? window.__answers[e.name] : { vec: window.__fx.colourVec(bmp) });
  }, clips);
  await run(page, '#btn-pick');
  let r = await rowsOf(page, '#setup-rows');
  eq([r.Photos, r.Videos, r['Not yet sorted']], ['6', '3', '9'], 'counts');
  await page.click('#by-example');
  const setup = () => page.evaluate(() => [document.querySelector('#newest').value, document.querySelector('#by-cap').textContent]);
  eq(await setup(), ['6', 'Each photo is compared with your example photos in filter-examples/, each video with your example videos, and goes to the closest folder, or stays as unsure. Videos are left out: no example folder has videos.'],
    'no example videos anywhere: the run takes photos only');
  await page.evaluate(() => { window.filter.RULES.minSim = 0.4; });
  await sort(page);
  eq(Object.values(await plan(page)).flat().length, 6, 'photos only');
  await page.click('#btn-restart'); await page.click('#btn-restart');
  // Gary adds an example video to red and to blue sky; green keeps photos only.
  await page.evaluate(async (clips) => {
    const fx = window.__fx, ex = await fx.dir('DCIM/Camera/filter-examples');
    await fx.put(await ex.getDirectoryHandle('red'), 'red_clip.webm', fx.unb64(clips.rrr));
    await fx.put(await ex.getDirectoryHandle('blue sky'), 'sky_clip.webm', fx.unb64(clips.bbb));
  }, clips);
  await run(page, '#btn-change');
  r = await rowsOf(page, '#setup-rows');
  eq(r.Examples, 'blue sky 3 + 1 video, green 2, red 4 + 1 video (3 each is best); not used: Unsure: a name filter keeps for itself, empty: no photos or videos', 'examples row counts the videos');
  eq(await setup(), ['9', 'Each photo is compared with your example photos in filter-examples/, each video with your example videos, and goes to the closest folder, or stays as unsure.'], 'videos taken now');
  const before = await camTree(page);
  await sort(page);
  eq(sortPlan(await plan(page)), sortPlan({
    red: ['PXL_20261030_100600000.jpg', 'PXL_20261030_100100000.jpg', 'PXL_20261030_090300000.webm'],
    green: ['PXL_20261030_100500000.jpg'],
    'blue sky': ['PXL_20261030_100400000.jpg', 'PXL_20261030_090200000.webm'],
    unsure: ['PXL_20261030_100300000.jpg', 'PXL_20261030_100200000.jpg', 'PXL_20261030_090100000.webm'],
  }), 'plan: the photos as before, the videos by the example videos');
  const it = await page.evaluate(() => Object.fromEntries(window.filter.state.plan.map((p) => [p.name, { reason: p.reason, kind: p.kind, example: p.best && p.best.example, score: p.score }])));
  assert(/^red 1\.00 \(like red_clip\.webm\), next blue sky -0\.(49|50|51)$/.test(it['PXL_20261030_090300000.webm'].reason), 'red video: ' + it['PXL_20261030_090300000.webm'].reason);
  assert(/^blue sky 0\.8[67] \(like sky_clip\.webm\), next red -?0\.0\d$/.test(it['PXL_20261030_090200000.webm'].reason), 'frames averaged: ' + it['PXL_20261030_090200000.webm'].reason);
  assert(/^nothing close: (red|blue sky) -0\.(49|50|51) \(like (red|sky)_clip\.webm\), next (red|blue sky) -0\.(49|50|51)$/.test(it['PXL_20261030_090100000.webm'].reason), 'green video: ' + it['PXL_20261030_090100000.webm'].reason);
  const photos = Object.values(it).filter((x) => x.kind === 'photo');
  assert(photos.length === 6 && photos.every((x) => /\.jpg$/.test(x.example)), 'photos are compared with example photos only');
  eq(await page.evaluate(() => [...document.querySelectorAll('.group[data-category="unsure"] .ph')].map((b) => window.filter.state.plan[b.dataset.index].name)),
    ['PXL_20261030_090100000.webm', 'PXL_20261030_100200000.jpg', 'PXL_20261030_100300000.jpg'], 'videos and photos together, least sure first');
  await run(page, '#btn-copy');
  const after = await camTree(page);
  eq(onlyRoot(after), onlyRoot(before), 'the camera folder itself is exactly as before');
  eq(examplesOnly(after), examplesOnly(before), 'filter-examples exactly as before');
  eq(filesIn(after, 'red'), ['PXL_20261030_090300000.webm', 'PXL_20261030_100100000.jpg', 'PXL_20261030_100600000.jpg'], 'red/ holds its photos and its video');
  eq([after['red/PXL_20261030_090300000.webm'], after['blue sky/PXL_20261030_090200000.webm']], [before['PXL_20261030_090300000.webm'], before['PXL_20261030_090200000.webm']], 'the videos byte-identical');
  const log = await readLog(page, filesIn(after, 'filter-logs')[0]);
  eq(log.examples.map((u) => [u.folder, u.photos.length, u.videos]), [['blue sky', 3, ['sky_clip.webm']], ['green', 2, []], ['red', 4, ['red_clip.webm']]], 'the example videos used');
  eq(log.result, { copied: 6, skipped: 0, stayed: 3, stopped: null }, 'log result');
  await page.click('#btn-details');
  await page.waitForSelector('#notice:not([hidden])');
  const lines = (await page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))).split('\n');
  assert(/^filter v[\d.]+ run by example \d\d\/\d\d\/\d\d \d{4} hrs, 6 photos, 3 videos, [\d.]+ s per photo, [\d.]+ s per video, examples blue sky 3 \+ 1 video, green 2, red 4 \+ 1 video, bars 0\.40 and gap 0\.05, for videos 0\.32 and 0\.05$/.test(lines[0]), 'header: ' + lines[0]);
  eq(lines.length, 10, 'a line per file');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('real models: a video is seen by its frames, by description and by example', async () => {
  const { ctx, page } = await newApp({ models: 'real' });
  const clip = (pattern, hue, seed) => clipBytes(page, [0, 1, 2].map((k) => ({ pattern, hue, seed: seed + k })), { w: 512, h: 384 });
  const clips = { stripes: await clip('stripes', 10, 7), rings: await clip('rings', 120, 20), camera: await clip('stripes', 220, 46) };
  await page.evaluate(async (clips) => {
    const fx = window.__fx, cam = await fx.dir('DCIM/Camera'), ex = await fx.dir('DCIM/Camera/filter-examples');
    for (const kind of ['stripes', 'rings']) await fx.put(await ex.getDirectoryHandle(kind, { create: true }), kind + '.webm', fx.unb64(clips[kind]));
    await fx.put(cam, 'PXL_20261030_100000000.webm', fx.unb64(clips.camera));
    window.__pick = cam;
  }, clips);
  await run(page, '#btn-pick');
  await sort(page);
  let r = await page.evaluate(() => window.filter.state.plan.map((p) => [p.category, p.reason, !!p.thumb, (p.frames || []).length]));
  console.log('      real models on a drawn clip: ' + r.map((x) => x[0] + ' (' + x[1] + ')').join('; '));
  eq(r.length, 1, 'the video');
  assert(r[0][2] && r[0][3] === 3 && /^(\d of 3 frames \w+: |frames disagree: |nothing clear in any frame: )/.test(r[0][1]), 'three frames recognised and voted on: ' + r[0][1]);
  const head = (await page.evaluate(() => window.filter.runDetails())).split('\n')[0];
  assert(/ hrs, 1 video, [\d.]+ s per video, closer look for \d$/.test(head), 'a run of videos only says nothing of photos: ' + head);
  await page.click('#btn-restart'); await page.click('#btn-restart');
  await page.click('#by-example');
  await sort(page);
  r = await page.evaluate(() => window.filter.state.plan.map((p) => [p.category, p.reason]));
  console.log('      real embedder on a drawn clip: ' + r.map((x) => x[0] + ' (' + x[1] + ')').join('; '));
  eq(r.map((x) => x[0]), ['stripes'], 'stripes in a new hue go to the stripes example video');
  const real = page.errors.filter((e) => e !== 'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.');
  assert(real.length === 0, real.join('; '));
  await ctx.close();
});

test('real embedder: drawn patterns go to the folder of their own pattern, a pattern with no folder is unsure', async () => {
  const { ctx, page } = await newApp({ models: 'real' });
  await page.evaluate(async () => {
    const fx = window.__fx, cam = await fx.dir('DCIM/Camera'), ex = await fx.dir('DCIM/Camera/filter-examples');
    for (const kind of ['stripes', 'checks', 'rings']) {
      const d = await ex.getDirectoryHandle(kind, { create: true });
      for (const [i, hue] of [10, 120, 220].entries()) await fx.put(d, kind + '_' + i + '.jpg', await fx.pattern(kind, hue, 7 + i * 13));
    }
    // New hue and new spacing for each pattern; dots have no folder.
    for (const [i, kind] of ['stripes', 'checks', 'rings', 'dots'].entries()) await fx.put(cam, 'PXL_20261030_10' + i + '000000.jpg', await fx.withExif(await fx.pattern(kind, 300, 46)));
    window.__pick = cam;
  });
  await run(page, '#btn-pick');
  await page.click('#by-example');
  // Drawn patterns score higher with each other than photos do (dots 0.44 to checks),
  // so this test of the embedder keeps its own bar; the phone's is set from Gary's runs.
  await page.evaluate(() => { window.filter.RULES.minSim = 0.5; });
  await sort(page);
  eq(await screen(page), 'review', 'screen');
  const r = await page.evaluate(() => window.filter.state.plan.map((p) => [p.name, p.category, p.reason]));
  console.log('      real embedder on drawn patterns: ' + r.map((x) => x[1] + ' (' + x[2] + ')').join('; '));
  eq(r.map((x) => x[1]), ['unsure', 'rings', 'checks', 'stripes'], 'dots, rings, checks, stripes (newest first)');
  const real = page.errors.filter((e) => e !== 'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.');
  assert(real.length === 0, real.join('; '));
  await ctx.close();
});

test('real models: the classifier, face detector and object detector run offline on synthetic photos', async () => {
  const { ctx, page } = await newApp({ models: 'real' });
  await page.evaluate(async () => {
    const fx = window.__fx, cam = await fx.dir('DCIM/Camera');
    await fx.put(cam, 'PXL_20261029_120000000.jpg', await fx.withExif(await fx.picture(2, { w: 1600, h: 1200 }), { thumb: await fx.picture(2, { w: 320, h: 240 }) }));
    await fx.put(cam, 'PXL_20261029_110000000.jpg', await fx.withExif(await fx.picture(5, { w: 900, h: 1200 })));
    window.__pick = cam;
  });
  await run(page, '#btn-pick');
  await sort(page);
  eq(await screen(page), 'review', 'screen');
  const r = await page.evaluate(() => window.filter.state.plan.map((p) => [p.category, p.reason, !!p.thumb]));
  eq(r.length, 2, 'both photos');
  for (const [c, reason, thumb] of r) assert(c && reason.length > 5 && thumb, 'recognised: ' + c + ', ' + reason);
  console.log('      real models on synthetic shapes: ' + r.map((x) => x[0] + ' (' + x[1] + ')').join('; '));
  const real = page.errors.filter((e) => e !== 'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.');
  assert(real.length === 0, real.join('; '));
  await ctx.close();
});

test('offline: the service worker caches the app, MediaPipe and the four models', async () => {
  const { ctx, page } = await newApp({ sw: true });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async (version) => {
    const keys = await caches.keys();
    if (!keys.includes('filter-v' + version)) return false;
    const v = keys.find((k) => k.startsWith('filter-mediapipe-'));
    return v && (await (await caches.open(v)).keys()).length === 7;
  }, VERSION, { timeout: 60000, polling: 250 });
  await ctx.setOffline(true);
  await page.reload(); await ready(page);
  const r = await page.evaluate(async () => {
    const font = await document.fonts.load('600 14px "Public Sans"');
    return { title: document.title, font: font.length,
      models: await Promise.all(['efficientnet_lite0', 'blaze_face_short_range', 'efficientdet_lite0', 'mobilenet_v3_large'].map(async (m) => !!(await caches.match('vendor/mediapipe/' + m + '.tflite')))) };
  });
  eq(r, { title: 'filter', font: 1, models: [true, true, true, true] }, 'offline page, font and the four models');
  await ctx.close();
});

test('setup: sort photos only, videos only, or both; remembered; said plainly when there is none of the kind chosen', async () => {
  const { ctx, page } = await newApp();
  // Remembered on the phone: the choice is read when filter starts.
  await page.evaluate(() => localStorage.setItem('filter-kinds', 'video'));
  await page.reload(); await ready(page);
  eq(await page.evaluate(() => window.filter.state.kinds), 'video', 'remembered');
  await page.evaluate(() => localStorage.setItem('filter-kinds', 'nonsense'));
  await page.reload(); await ready(page);
  eq(await page.evaluate(() => window.filter.state.kinds), 'both', 'anything else is both');
  await openCamera(page);
  const view = () => page.evaluate(() => ({
    on: ['photo', 'video', 'both'].filter((k) => document.querySelector('#kinds-' + k).getAttribute('aria-checked') === 'true'),
    label: document.querySelector('#newest-label').textContent, n: document.querySelector('#newest').value,
    sortOff: document.querySelector('#btn-sort').disabled, note: document.querySelector('#setup-note').textContent,
    small: [...document.querySelectorAll('button')].filter((b) => b.offsetParent && (b.offsetWidth < 44 || b.offsetHeight < 44)).map((b) => b.id || b.textContent),
  }));
  let v = await view();
  eq([v.on, v.label, v.n, v.small], [['both'], 'Newest photos and videos to sort', '13', []], 'both at the start; tap targets');
  await page.click('#kinds-video');
  v = await view();
  eq([v.on, v.label, v.n], [['video'], 'Newest videos to sort', '3'], 'videos only');
  eq(await page.evaluate(() => localStorage.getItem('filter-kinds')), 'video', 'kept on the phone');
  await sort(page);
  eq(sortPlan(await plan(page)), sortPlan({ people: ['PXL_20261029_095200000.webm'], other: ['PXL_20261029_095100000.webm', 'PXL_20261029_095000000.mp4'] }), 'only the videos sorted');
  await page.evaluate(() => window.filter.show('setup'));
  await page.click('#kinds-photo');
  v = await view();
  eq([v.on, v.label, v.n], [['photo'], 'Newest photos to sort', '10'], 'photos only');
  await sort(page);
  const want = Object.fromEntries(Object.entries(EXPECTED_PLAN).map(([k, ns]) => [k, ns.filter((n) => !/\.(webm|mp4)$/.test(n))]).filter(([, ns]) => ns.length));
  eq(sortPlan(await plan(page)), sortPlan(want), 'only the photos sorted');
  eq(await page.evaluate(() => window.filter.state.lastRun.kinds), 'photo', 'the run records the choice');
  // A folder with photos only: videos only has nothing to take.
  await page.evaluate(async () => {
    const d = await window.__fx.dir('DCIM/Plain');
    await window.__fx.put(d, 'PXL_20261030_090000000.jpg', await window.__fx.picture(1));
    window.__pick = d;
    window.filter.show('setup');
  });
  await run(page, '#btn-change');
  await page.click('#kinds-video');
  v = await view();
  eq([v.sortOff, v.note], [true, 'No videos in this folder.'], 'none of the kind chosen');
  // By example with no example videos: videos only says why there is nothing.
  await page.evaluate(async () => { window.__pick = await window.__fx.exampleCamera(); });
  await run(page, '#btn-change');
  await page.click('#by-example');
  v = await view();
  eq([v.sortOff, v.note], [true, 'Nothing here to sort by example: see above.'], 'by example, videos only, no example videos');
  assert((await text(page, '#by-cap')).endsWith('Videos are left out: no example folder has videos.'), 'says why');
  await page.click('#kinds-photo');
  assert(!(await text(page, '#by-cap')).includes('left out'), 'photos only: nothing to say about videos');
  eq((await view()).sortOff, false, 'photos by example can run');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

/* ---------- Typed folders (F5) ---------- */

// Python's numbers for TinyCLIP (onnxruntime 1.24 and the model's own tokenizer.json, 05/11/26):
// the tokens of each phrase, and the cosine between a picture drawn from a formula (below) and three phrases.
const CLIP_TOKENS = {"a photo of receipts": [49406, 320, 1125, 539, 41181, 49407], "a photo of hawker food": [49406, 320, 1125, 539, 39051, 1559, 49407], "a photo of Mum's birthday cake": [49406, 320, 1125, 539, 4030, 568, 1166, 2972, 49407], "a photo of  my   car": [49406, 320, 1125, 539, 607, 1615, 49407], "a photo of the 2026 F1 race": [49406, 320, 1125, 539, 518, 273, 271, 273, 277, 325, 272, 2471, 49407], "a photo of café crème": [49406, 320, 1125, 539, 15304, 1075, 12138, 614, 49407], "a photo of 日本の寿司": [49406, 320, 1125, 539, 39121, 44353, 21575, 161, 107, 123, 34517, 372, 49407], "a photo of cats & dogs!!": [49406, 320, 1125, 539, 3989, 261, 3255, 748, 49407], "a photo of hello-world (test)": [49406, 320, 1125, 539, 3306, 268, 1002, 263, 1628, 264, 49407], "a photo of IT'S A DOG's life": [49406, 320, 1125, 539, 585, 568, 320, 1929, 568, 970, 49407], "a photo of 🐱 emoji": [49406, 320, 1125, 539, 22979, 16327, 49407], "a photo of naïve façade": [49406, 320, 1125, 539, 1097, 35689, 563, 778, 10067, 1928, 49407], "a photo of x2": [49406, 320, 1125, 539, 343, 273, 49407], "a photo of antidisestablishmentarianism": [49406, 320, 1125, 539, 3120, 4262, 7726, 12658, 1585, 44351, 49407], "a photo of mí casa": [49406, 320, 1125, 539, 76, 23928, 14643, 49407]};
const CLIP_COS = {"a photo of receipts": 0.141, "a photo of hawker food": 0.1286, "a photo of Mum's birthday cake": 0.0988};

test('typedProblem: names that cannot be folders, filter\'s own, repeats; typedName tidies spaces', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    return [c.typedName('  hawker   food '), ...['receipts', 'Hawker food', '', '   ', 'a'.repeat(30), 'a'.repeat(31), 'a/b', 'a\\b', 'what?', 'x:y', '.hidden', 'Food', 'OTHER', 'unsure',
      'filter-logs', 'Filter-Examples', 'RECEIPTS', 'my cat'].map((n) => c.typedProblem(n, ['receipts']))];
  });
  eq(r, ['hawker food', 'already there', null, 'type what is in the pictures', 'type what is in the pictures', null, 'at most 30 letters',
    'a folder name cannot hold / \\ : * ? " < > |', 'a folder name cannot hold / \\ : * ? " < > |', 'a folder name cannot hold / \\ : * ? " < > |',
    'a folder name cannot hold / \\ : * ? " < > |', 'a name starting with a dot would be hidden', 'already one of filter\'s own folders',
    'already one of filter\'s own folders', 'already one of filter\'s own folders', 'already one of filter\'s own folders', 'already one of filter\'s own folders',
    'already there', null], 'problems');
  await ctx.close();
}, { core: true });

test('typedPick: the best typed name wins only above every stand-in and at the bar; a stand-in meaning the same is left out', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core, R = window.filter.RULES;
    const typed = [{ name: 'receipts', vec: [1, 0, 0, 0] }, { name: 'hawker food', vec: [0, 1, 0, 0] }];
    const stand = [{ folder: 'other', text: 'a photo of an object', vec: [0, 0, 0, 1] }];
    const pick = (v, t = typed, s = stand, rules = R) => c.typedPick(v, t, s, rules);
    // At the bar: one rival at the same score shares 50/50, so 0.5 exactly.
    const tie = pick([1, 0, 0, 1], [typed[0]]);
    return {
      none: pick([1, 0, 0, 0], []),
      clear: pick([1, 0, 0, 0]),
      standBetter: pick([0.2, 0, 0, 1]),
      torn: pick([1, 1, 0, 0.1]),
      tieAt: tie.category, tieShare: tie.best.share,
      tieAbove: pick([1, 0, 0, 1], [typed[0]], stand, { ...R, typedMin: 0.5000001 }).category,
      // "drinks" and a stand-in with nearly its words: the stand-in is left out for it, and only for it.
      same: pick([0, 0, 1, 0.1], [{ name: 'drinks', vec: [0, 0, 1, 0] }], [{ folder: 'food', text: 'a photo of a drink', vec: [0, 0, 1, 0.1] }]).category,
      kept: pick([0, 0, 1, 0.1], [{ name: 'drinks', vec: [0, 0, 1, 0] }], [{ folder: 'food', text: 'a photo of a drink', vec: [0, 0, 1, 0.1] }], { ...R, typedSameText: 0.999 }).category,
      scale: [pick([1, 0.6, 0, 0.5]).category, pick([1, 0.6, 0, 0.5], typed, stand, { ...R, typedScale: 1 }).category],
    };
  });
  eq(r.none, { category: null, reason: '', best: null, next: null }, 'no typed folders');
  eq([r.clear.category, r.clear.reason], ['receipts', 'receipts 1.00 (1.00), next hawker food 0.00'], 'clear');
  eq(r.clear.best.name, 'receipts', 'best');
  eq([r.standBetter.category, r.standBetter.reason], [null, 'own folders: receipts 0.00 (0.20), next a photo of an object 0.98, a stand-in fits better'], 'a stand-in fits better');
  eq(r.torn.category, null, 'torn between two typed names');
  assert(/^own folders: (receipts|hawker food) 0\.50 \(0\.71\), next (receipts|hawker food) 0\.71, not sure enough$/.test(r.torn.reason), 'torn: ' + r.torn.reason);
  eq([r.tieAt, Math.abs(r.tieShare - 0.5) < 1e-9, r.tieAbove], ['receipts', true, null], 'the bar at its edge');
  eq([r.same, r.kept], ['drinks', null], 'a stand-in with the same words is left out');
  eq(r.scale, ['receipts', null], 'a smaller scale spreads the share');
  await ctx.close();
}, { core: true });

test('clipPixels: CLIP\'s scaling, in three planes; clipTokens: start and end marks, truncation, unknown pieces', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(() => {
    const c = window.filter.core;
    const px = Array.from(c.clipPixels(new Uint8ClampedArray([255, 0, 128, 7, 0, 255, 0, 255])));
    const vocab = { 'a</w>': 5, 'b</w>': 6, 'ab</w>': 7, 'c': 8, 'cd</w>': 9 };
    const bpe = c.clipBpe(vocab, '#version: 0.2\na b</w>\nc d</w>\n');
    return { px: px.map((x) => +x.toFixed(4)), ab: c.clipTokens('AB', bpe), parts: c.clipTokens('a  b x', bpe), cd: c.clipTokens('cd', bpe),
      cut: c.clipTokens('a a a a a', bpe, 4), word: c.clipWord(bpe, 'ab') };
  });
  const m = [0.48145466, 0.4578275, 0.40821073], s = [0.26862954, 0.26130258, 0.27577711];
  const want = [(1 - m[0]) / s[0], (0 - m[0]) / s[0], (0 - m[1]) / s[1], (1 - m[1]) / s[1], (128 / 255 - m[2]) / s[2], (0 - m[2]) / s[2]].map((x) => +x.toFixed(4));
  eq(r.px, want, 'pixels: red plane, green plane, blue plane; alpha ignored');
  eq(r.ab, [49406, 7, 49407], 'lower case, merged');
  eq(r.parts, [49406, 5, 6, 49407, 49407], 'words apart; an unknown piece is the end mark');
  eq(r.cd, [49406, 9, 49407], 'a merge across the word end');
  eq(r.cut, [49406, 5, 5, 49407], 'cut to the length, the end mark kept');
  eq(r.word, ['ab</w>'], 'clipWord');
  await ctx.close();
}, { core: true });

test('clipTokens with CLIP\'s own word list gives the tokens of the model\'s tokenizer.json, accents, digits and emoji too', async () => {
  const { ctx, page } = await newApp();
  const r = await page.evaluate(async (phrases) => {
    const c = window.filter.core;
    const bpe = c.clipBpe(await (await fetch('vendor/clip/vocab.json')).json(), await (await fetch('vendor/clip/merges.txt')).text());
    return Object.fromEntries(phrases.map((p) => [p, c.clipTokens(p, bpe)]));
  }, Object.keys(CLIP_TOKENS));
  eq(r, CLIP_TOKENS, 'tokens');
  await ctx.close();
}, { core: true });

// The camera folder with three typed folders, and the stand-in's numbers: receipts,
// hawker food and drinks along three axes, the stand-ins along a fourth (but one).
async function openTyped(page, names = ['receipts', 'hawker food', 'drinks']) {
  await openCamera(page);
  for (const n of names) { await page.fill('#typed-name', n); await run(page, '#btn-typed-add'); }
  await page.evaluate(() => {
    const W = { 'a photo of receipts': [1, 0, 0, 0], 'a photo of hawker food': [0, 1, 0, 0], 'a photo of drinks': [0, 0, 1, 0], 'a photo of a drink': [0, 0, 1, 0.1] };
    window.__words = [];
    window.filter.recog.overrideText = (w) => { window.__words.push(w); return W[w] || [0, 0, 0, 1]; };
    const A = window.__answers;
    A['PXL_20261029_100600000.jpg'].clip = [1, 0, 0, 0];          // the text page: receipts, before F1's documents
    A['PXL_20261029_100800000.jpg'].clip = [0, 1, 0, 0.05];       // the pizza: hawker food, before F1's food
    A['PXL_20261029_100700000.jpg'].clip = [0.05, 0, 0, 1];       // the seashore: a stand-in fits better, F1 says scenery
    A['PXL_20261029_100900000.jpg'].clip = [0.7, 0.7, 0, 0.1];    // the dog: torn between two, F1 says pets
    A['PXL_20250101_120000000.jpg'].clip = [0, 0, 1, 0.1];        // the cat: drinks; "a drink" is left out for it
    // The red, red, blue clip: its red frames are receipts by typed, so the video is.
    const F = window.__fx.FRAMES;
    A['PXL_20261029_095200000.webm'] = { frames: { red: { ...F.red, clip: [1, 0, 0, 0] }, blue: F.blue, green: F.green } };
  });
}

test('setup: typed folders are added, refused with a reason, edited, removed and remembered; hidden by example', async () => {
  const { ctx, page } = await newApp({ persistent: true });
  await openCamera(page);
  const add = async (t) => { await page.fill('#typed-name', t); await run(page, '#btn-typed-add'); };
  const view = () => page.evaluate(() => ({ chips: [...document.querySelectorAll('#typed-list .chip button:first-child')].map((b) => b.textContent),
    cap: document.querySelector('#typed-cap').textContent, box: document.querySelector('#typed-name').value, copies: document.querySelector('#copies-cap').textContent,
    hidden: document.querySelector('#typed-field').hidden, addOff: document.querySelector('#btn-typed-add').disabled,
    small: [...document.querySelectorAll('button')].filter((b) => b.offsetParent && (b.offsetWidth < 44 || b.offsetHeight < 44)).map((b) => b.id || b.textContent) }));
  let v = await view();
  eq([v.chips, v.cap, v.hidden], [[], 'None yet. Optional.', false], 'none at the start');
  await add('receipts');
  await add('  hawker   food ');
  await add('Food');
  v = await view();
  eq(v.chips, ['receipts', 'hawker food'], 'two added, spaces tidied');
  eq([v.cap, v.box], ['Food: already one of filter\'s own folders.', 'Food'], 'a fixed folder refused, the words kept in the box');
  await add('RECEIPTS');
  eq((await view()).cap, 'RECEIPTS: already there.', 'a repeat refused');
  await add('drinks');
  v = await view();
  assert(v.cap.startsWith('Each photo, and each frame of a video, is checked against these first'), 'caption: ' + v.cap);
  eq(v.copies, 'Files go into subfolders here: receipts, hawker food, drinks, people, pets, food, screenshots, documents, scenery, videos beside the photos. Files in "other" stay where they are. You check the plan first, then choose copy or move; a copy leaves every original where it is.', 'where files go');
  eq(v.small, [], 'tap targets');
  // Tap a name to edit it: it goes back in the box. The cross removes it.
  await page.click('#typed-list .chip:nth-child(2) button:first-child');
  v = await view();
  eq([v.chips, v.box], [['receipts', 'drinks'], 'hawker food'], 'edit puts the words back');
  await page.fill('#typed-name', 'hawker stalls');
  await page.press('#typed-name', 'Enter');
  await idle(page);
  await page.click('#typed-list .chip:nth-child(1) button.x');
  eq((await view()).chips, ['drinks', 'hawker stalls'], 'edited with Enter, one removed');
  for (const n of ['a', 'b', 'c', 'd']) await add(n);
  v = await view();
  eq([v.chips.length, v.addOff], [6, true], 'six at most');
  await page.reload(); await ready(page);
  eq(await page.evaluate(() => window.filter.state.typed), ['drinks', 'hawker stalls', 'a', 'b', 'c', 'd'], 'remembered on the phone');
  // A list kept on the phone that holds a bad name keeps the rest.
  await page.evaluate(() => localStorage.setItem('filter-typed', JSON.stringify(['ok', 'a/b', 'OK', 7, 'pets', 'fine'])));
  await page.reload(); await ready(page);
  eq(await page.evaluate(() => window.filter.state.typed), ['ok', 'fine'], 'bad names dropped');
  await page.evaluate(async () => { window.__pick = await window.__fx.exampleCamera(); });
  await run(page, '#btn-change');
  await page.click('#by-example');
  eq((await view()).hidden, true, 'by example: no typed folders');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('typed folders: none typed, TinyCLIP is never loaded or run and the plan is F1\'s', async () => {
  const { ctx, page } = await newApp();
  await openCamera(page);
  await page.evaluate(() => {
    window.filter.recog.loadClip = () => { throw new Error('no typed folders: TinyCLIP must not load'); };
    window.filter.recog.clipImage = () => { throw new Error('no typed folders: TinyCLIP must not run'); };
  });
  await sort(page);
  eq(sortPlan(await plan(page)), sortPlan(EXPECTED_PLAN), 'F1 plan without typed folders');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('typed folders: checked first, F1 decides the rest; a video by its frames; copies, log and details', async () => {
  const { ctx, page } = await newApp({ clipboard: true });
  await openTyped(page);
  await page.evaluate(() => {
    window.__seen = 0;
    const f = window.filter.recog.clipImage.bind(window.filter.recog);
    window.filter.recog.clipImage = (b, e) => { window.__seen++; return f(b, e); };
  });
  await sort(page);
  eq(await screen(page), 'review', 'screen');
  const want = { ...EXPECTED_PLAN,
    receipts: ['PXL_20261029_100600000.jpg', 'PXL_20261029_095200000.webm'], 'hawker food': ['PXL_20261029_100800000.jpg'], drinks: ['PXL_20250101_120000000.jpg'],
    documents: [], food: [], pets: ['PXL_20261029_100900000.jpg'], people: ['PXL_20261029_101000000.jpg', 'PXL_20261029_100200000.jpg'] };
  for (const k of Object.keys(want)) if (!want[k].length) delete want[k];
  eq(sortPlan(await plan(page)), sortPlan(want), 'plan');
  const words = await page.evaluate(() => window.__words);
  eq(words.length, 3 + 13, 'the words of each typed name and each stand-in read once per run');
  // 10 photos less 2 screenshots by name... every photo and every frame is looked at once.
  const r = await page.evaluate(() => ({
    heads: [...document.querySelectorAll('.group-head')].map((h) => h.textContent.replace(/stay here.*/, '')),
    items: Object.fromEntries(window.filter.state.plan.map((p) => [p.name, p.reason])),
    frames: window.filter.state.plan.find((p) => p.name === 'PXL_20261029_095200000.webm').frames.map((f) => f.category),
    seen: window.__seen,
  }));
  eq(r.heads.slice(0, 3), ['receipts ▸ 2', 'hawker food ▸ 1', 'drinks ▸ 1'], 'Gary\'s folders first');
  eq(r.seen, 10 + 3 + 3, 'TinyCLIP saw each photo once and each frame of the two playable videos');
  eq(r.frames, ['receipts', 'receipts', 'pets'], 'the video\'s frames: red, red, then blue (a dog)');
  eq(r.items['PXL_20261029_100600000.jpg'], 'receipts 1.00 (1.00), next hawker food 0.00', 'text page');
  assert(r.items['PXL_20261029_100700000.jpg'].endsWith('(own folders: receipts 0.00 (0.05), next a photo of a person 1.00, a stand-in fits better)'), 'seashore: ' + r.items['PXL_20261029_100700000.jpg']);
  assert(/^golden retriever 0\.40, pets 0\.60 \(own folders: (receipts|hawker food) 0\.50 \(0\.70\), next (receipts|hawker food) 0\.70, not sure enough\)$/.test(r.items['PXL_20261029_100900000.jpg']), 'dog: ' + r.items['PXL_20261029_100900000.jpg']);
  assert(/^2 of 3 frames receipts: receipts 1\.00/.test(r.items['PXL_20261029_095200000.webm']), 'video: ' + r.items['PXL_20261029_095200000.webm']);
  // The sheet offers Gary's folders too.
  await page.click('.group[data-category="hawker food"] .ph');
  eq(await page.evaluate(() => [...document.querySelectorAll('#sheet-targets button')].map((b) => b.dataset.category)),
    ['receipts', 'hawker food', 'drinks', 'people', 'pets', 'food', 'screenshots', 'documents', 'scenery', 'other'], 'sheet');
  await page.click('#sheet-targets button[data-category="food"]');
  await page.click('#btn-review-details');
  const details = await page.evaluate(() => navigator.clipboard.readText());
  assert(/, own folders receipts, hawker food, drinks \(bar 0\.50, checked 16\)/.test(details.split('\n')[0]), 'details header: ' + details.split('\n')[0]);
  assert(details.includes('PXL_20261029_100800000.jpg ▸ food (filter said hawker food): hawker food 1.00'), 'details: the change shows');
  await run(page, '#btn-copy');
  eq(await screen(page), 'done', 'done');
  const tree = await camTree(page);
  eq([filesIn(tree, 'receipts'), filesIn(tree, 'drinks'), filesIn(tree, 'hawker food')], [['PXL_20261029_095200000.webm', 'PXL_20261029_100600000.jpg'], ['PXL_20250101_120000000.jpg'], []],
    'copies in Gary\'s folders; hawker food never made, as its one photo was sent to food');
  const logName = (await page.evaluate(async () => { const n = []; for await (const k of (await window.__fx.dir('DCIM/Camera/filter-logs')).keys()) n.push(k); return n; }))[0];
  const log = await readLog(page, logName);
  eq([log.typed.names, log.typed.typedMin, log.typed.standIns.length], [['receipts', 'hawker food', 'drinks'], 0.5, 13], 'log: the typed folders and the bar');
  const d = log.decisions.find((x) => x.name === 'PXL_20250101_120000000.jpg');
  eq([d.folder, d.typed.best.name, +d.typed.best.score.toFixed(4), d.typed.best.share > 0.99], ['drinks', 'drinks', 0.995, true], 'log: each file\'s typed scores');
  // Typed folders are ordinary folders to undo: a name with a space too.
  const copied = (t) => ['receipts', 'drinks', 'hawker food'].flatMap((d) => filesIn(t, d));
  // Sorted by typed folders counts as sorted for the next run; a typed folder removed and added again is listed again.
  await run(page, '#btn-again');
  eq((await rowsOf(page, '#setup-rows'))['Already sorted'], '10', 'already sorted: 3 in Gary\'s folders, 7 in F1\'s');
  await page.click('#typed-list .chip:nth-child(3) button.x');
  eq((await rowsOf(page, '#setup-rows'))['Already sorted'], '10', 'the row is from the folder as opened');
  eq(await page.evaluate(() => window.filter.state.sortedAll.has('PXL_20250101_120000000.jpg')), false, 'drinks removed: its file is not sorted');
  await page.fill('#typed-name', 'drinks'); await run(page, '#btn-typed-add');
  eq(await page.evaluate(() => window.filter.state.sortedAll.has('PXL_20250101_120000000.jpg')), true, 'drinks again: sorted again');
  eq(copied(await camTree(page)).length, 3, 'three copies in Gary\'s folders');
  await undoTwice(page, '#btn-undo-last');
  eq(copied(await camTree(page)), [], 'undo takes them back');
  assert(page.errors.length === 0, page.errors.join('; '));
  await ctx.close();
});

test('typed folders: a model that fails to load changes nothing', async () => {
  const { ctx, page } = await newApp();
  await openTyped(page);
  await page.evaluate(() => { window.filter.recog.loadClip = () => Promise.reject(new Error('no model')); });
  await sort(page);
  eq(await screen(page), 'setup', 'back on setup');
  eq(await text(page, '#setup-note'), 'The models did not load: Error: no model. Try again; nothing was changed.', 'says so');
  eq(filesIn(await camTree(page), 'filter-logs'), [], 'no log, nothing written');
  await ctx.close();
});

test('real TinyCLIP: the tokenizer and both halves give Python\'s numbers; a run with typed folders works offline-ready', async () => {
  const { ctx, page } = await newApp({ models: 'real' });
  const r = await page.evaluate(async (phrases) => {
    const f = window.filter, m = await f.recog.loadClip();
    const tokens = Object.fromEntries(phrases.map((p) => [p, f.core.clipTokens(p, m.bpe)]));
    // The picture from a formula, so both sides draw the very same pixels at 224 x 224.
    const rgba = new Uint8ClampedArray(224 * 224 * 4);
    for (let y = 0; y < 224; y++) for (let x = 0; x < 224; x++) {
      const i = 4 * (y * 224 + x);
      rgba[i] = (x * 7 + y * 3) % 256; rgba[i + 1] = (x * x + y) % 256; rgba[i + 2] = (x ^ y) % 256; rgba[i + 3] = 255;
    }
    const out = await m.vision.run({ pixel_values: new m.ort.Tensor('float32', f.core.clipPixels(rgba), [1, 3, 224, 224]) });
    const img = Array.from(out.image_embeds.data);
    const words = await f.recog.clipTexts(phrases.slice(0, 3));
    return { tokens, cos: words.map((w) => f.core.cosine(img, w)), len: img.length };
  }, Object.keys(CLIP_TOKENS));
  eq(r.tokens, CLIP_TOKENS, 'tokens');
  eq(r.len, 512, '512 numbers per picture');
  const want = Object.values(CLIP_COS);
  assert(r.cos.every((c, i) => Math.abs(c - want[i]) < 0.01), 'cosines ' + r.cos.map((c) => c.toFixed(4)) + ' against Python ' + want);
  // A whole run with two typed folders on drawn pictures: everything is looked at and given a reason.
  await page.evaluate(async () => {
    const fx = window.__fx, cam = await fx.dir('DCIM/Camera');
    await fx.put(cam, 'PXL_20261029_120000000.jpg', await fx.withExif(await fx.textPage()));
    await fx.put(cam, 'PXL_20261029_110000000.jpg', await fx.withExif(await fx.pattern('stripes', 200, 5)));
    window.__pick = cam;
  });
  await run(page, '#btn-pick');
  for (const n of ['receipts', 'stripes']) { await page.fill('#typed-name', n); await run(page, '#btn-typed-add'); }
  await sort(page);
  eq(await screen(page), 'review', 'screen');
  const p = await page.evaluate(() => window.filter.state.plan.map((x) => [x.name, x.category, x.reason, x.typed && x.typed.best.name]));
  console.log('      real TinyCLIP on drawn pictures: ' + p.map((x) => x[1] + ' (' + x[2] + ')').join('; '));
  eq(p.length, 2, 'both');
  for (const x of p) assert(x[3] && x[2].length > 5, 'typed scores for ' + x[0]);
  const real = page.errors.filter((e) => e !== 'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.');
  assert(real.length === 0, real.join('; '));
  await ctx.close();
});

test('offline: TinyCLIP is not downloaded at install, and is kept once it has been used', async () => {
  const { ctx, page } = await newApp({ sw: true, models: 'real' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(async () => (await caches.keys()).some((k) => k.startsWith('filter-mediapipe-')), null, { timeout: 60000, polling: 250 });
  await page.reload(); await ready(page);    // the page is now controlled by the worker
  eq(await page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('filter-clip-'))), [], 'nothing at install');
  await page.evaluate(() => window.filter.recog.loadClip());
  const kept = await page.evaluate(async () => {
    const k = (await caches.keys()).find((x) => x.startsWith('filter-clip-'));
    return k ? (await (await caches.open(k)).keys()).map((r) => new URL(r.url).pathname.replace(/^\//, '')).sort() : [];
  });
  eq(kept, ['vendor/clip/merges.txt', 'vendor/clip/tinyclip_text_int8.onnx', 'vendor/clip/tinyclip_vision_int8.onnx', 'vendor/clip/vocab.json',
    'vendor/ort/ort-wasm-simd-threaded.wasm', 'vendor/ort/ort.wasm.bundle.min.js'], 'all six kept after the first use');
  await ctx.setOffline(true);
  await page.reload(); await ready(page);
  eq(await page.evaluate(async () => { const m = await window.filter.recog.loadClip(); return !!(m && m.vision && m.text && m.bpe); }), true, 'loads offline');
  await ctx.close();
});

/* ---------- Runner ---------- */

(async () => {
  pw = loadPlaywright();
  const srv = await startServer();
  BASE = 'http://127.0.0.1:' + srv.address().port;
  browser = await pw.chromium.launch();
  let pass = 0, fail = 0, skipped = 0;
  const t0 = Date.now();
  for (const t of tests) {
    if (ONLY_CORE && !t.core) continue;
    if (GREP && !GREP.test(t.name)) continue;
    const s = Date.now();
    try {
      await t.fn();
      pass++;
      console.log('PASS ' + t.name + '  (' + (Date.now() - s) + ' ms)');
    } catch (e) {
      if (e instanceof Skip) { skipped++; console.log('SKIP ' + t.name + ': ' + e.message); continue; }
      fail++;
      console.log('FAIL ' + t.name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 3).join('\n      '));
    }
  }
  if (!ONLY_CORE && !GREP) {
    if (foreignRequests.length) { fail++; console.log('FAIL no requests to other origins\n      ' + foreignRequests.join('\n      ')); }
    else { pass++; console.log('PASS no requests to other origins during the whole run'); }
  }
  await browser.close();
  srv.close();
  console.log('\nfilter_behave: ' + pass + ' passed, ' + fail + ' failed, ' + skipped + ' skipped  (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s)');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
