"use client";

import { useEffect, useRef } from "react";
import "./living-ascii-portrait.css";

/**
 * Living ASCII Portrait
 * Turns a photo into animated white-on-black ASCII "particles":
 *  - characters fly in from the top of the head and assemble the portrait
 *  - camera then zooms toward the face
 *  - characters flicker / shimmer ("living"), and push away from the mouse
 *
 * Props:
 *  src – image URL to use (default photo). Can also be swapped at runtime with the
 *        "Change photo" button, drag & drop, paste, or ?img=URL in the address bar.
 */
export default function LivingAsciiPortrait({ src = "/portrait.png" }) {
  const rootRef = useRef(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let disposed = false;
    let raf = 0;
    const cleanups = [];
    const $ = (id) => root.querySelector('#lap-' + id);
    const on = (target, type, fn, opts) => {
      target.addEventListener(type, fn, opts);
      cleanups.push(() => target.removeEventListener(type, fn, opts));
    };


    // Characters from dark -> bright
    const RAMP = " .`':,-;~=+i!lt1fjxzcvunoeaFJLCOZ0Q8%#&@";
    const N = RAMP.length;

    const cv = root.querySelector('canvas');
    const ctx = cv.getContext('2d');
    const panel = root.querySelector('#lap-panel');
    const toastEl = root.querySelector('#lap-toast');
    const ui = {
      density: root.querySelector('#lap-density'),
      contrast: root.querySelector('#lap-contrast'),
      cut: root.querySelector('#lap-cut'),
    };

    let W = 0, H = 0, DPR = 1;
    let img = null;

    // grid / particles
    let cols = 0, rows = 0, cellW = 0.6, cellH = 1; // world units: 1 = one row height
    let count = 0;
    let tx, ty, px, py, vx, vy, bri, delay, sx, sy, flick, born;
    let worldW = 0, worldH = 0;
    let revealOrigin = { x: 0, y: 0 };
    let faceFocus = { x: 0, y: 0 };

    // camera
    const cam = { x: 0, y: 0, s: 1, tx: 0, ty: 0, ts: 1 };
    let fitScale = 1;
    let zoomed = false;

    // timeline
    let t0 = performance.now();
    let introDone = false;
    let autoZoomAt = 0;

    // mouse
    const mouse = { x: -9999, y: -9999, active: false, down: false, dragged: false, lx: 0, ly: 0 };

    // glyph atlas
    let atlas = null, glyphPx = 0;

    function toast(msg, ms = 1800) {
      toastEl.textContent = msg; toastEl.classList.add('on');
      clearTimeout(toast._t); toast._t = setTimeout(() => toastEl.classList.remove('on'), ms);
    }

    // ---------- sizing ----------
    function resize() {
      if (outSize) { DPR = 1; W = outSize.w; H = outSize.h; }
      else { DPR = Math.min(window.devicePixelRatio || 1, 2); W = window.innerWidth; H = window.innerHeight; }
      cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
      if (count) computeFit();
    }

    function computeFit() {
      fitScale = Math.min((H * 0.92) / worldH, (W * 0.94) / worldW);
      if (!zoomed) { cam.ts = 1; cam.tx = worldW / 2; cam.ty = worldH / 2; }
    }

    // ---------- glyph atlas: each ramp char pre-rendered with its brightness ----------
    function buildAtlas(px) {
      glyphPx = px;
      const gw = Math.ceil(px * cellW / cellH) + 2, gh = px + 2;
      const levels = 3; // normal, highlighted, hot
      const c = document.createElement('canvas');
      c.width = gw * N; c.height = gh * levels;
      const g = c.getContext('2d');
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.font = `700 ${px}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
      for (let L = 0; L < levels; L++) {
        for (let i = 0; i < N; i++) {
          const k = i / (N - 1);
          let a = 0.38 + 0.62 * Math.pow(k, 0.6);
          if (L === 1) a = Math.min(1, a + 0.25);
          if (L === 2) a = 1;
          const shade = L === 2 ? 255 : Math.round(205 + 50 * k);
          g.fillStyle = `rgba(${shade},${shade},${shade},${a})`;
          g.fillText(RAMP[i], i * gw + gw / 2, L * gh + gh / 2 + px * 0.04);
        }
      }
      atlas = { canvas: c, gw, gh };
    }

    // ---------- image -> particles ----------
    function rebuild(keepIntro = false) {
      if (!img) return;
      const aspect = img.naturalWidth / img.naturalHeight;
      rows = +ui.density.value;
      cols = Math.max(10, Math.round(rows * aspect * cellH / cellW));
      worldW = cols * cellW; worldH = rows * cellH;

      const oc = document.createElement('canvas');
      oc.width = cols; oc.height = rows;
      const og = oc.getContext('2d', { willReadFrequently: true });
      og.imageSmoothingQuality = 'high';
      og.clearRect(0, 0, cols, rows);
      og.drawImage(img, 0, 0, cols, rows);
      const data = og.getImageData(0, 0, cols, rows).data;
      const total = cols * rows;

      const contrast = +ui.contrast.value / 100;
      const cut = +ui.cut.value / 100;

      // Is this a cut-out (transparent background)? Then the alpha channel decides
      // what is "subject" and dark areas (black hair, dark skin) are still drawn.
      let transparent = 0;
      for (let i = 0; i < total; i++) if (data[i * 4 + 3] < 128) transparent++;
      const hasAlpha = transparent > total * 0.02;

      const lum = new Float32Array(total);
      const mask = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
        lum[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        mask[i] = hasAlpha ? data[i * 4 + 3] / 255 : 1;
      }

      // Tone mapping over the subject only: mix of histogram equalisation and a
      // percentile stretch, so both a white coat and black hair keep visible texture.
      const hist = new Float64Array(256);
      let wsum = 0;
      for (let i = 0; i < total; i++) {
        if (mask[i] < 0.5) continue;
        hist[Math.min(255, (lum[i] * 255) | 0)] += 1; wsum++;
      }
      const cdf = new Float32Array(256);
      let acc = 0, p2 = 0, p98 = 1, got2 = false, got98 = false;
      for (let k = 0; k < 256; k++) {
        acc += hist[k]; cdf[k] = wsum ? acc / wsum : k / 255;
        if (!got2 && cdf[k] >= 0.02) { p2 = k / 255; got2 = true; }
        if (!got98 && cdf[k] >= 0.98) { p98 = k / 255; got98 = true; }
      }
      const span = Math.max(0.08, p98 - p2);
      const tone = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const l = lum[i];
        const eq = cdf[Math.min(255, (l * 255) | 0)];
        const st = Math.min(1, Math.max(0, (l - p2) / span));
        tone[i] = 0.4 * eq + 0.6 * st;
      }

      const FLOOR = 0.12; // darkest parts of the subject still get faint characters
      const val = new Float32Array(total);
      const keep = new Uint8Array(total);
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        const t = tone[i];
        const nb = (x > 0 ? tone[i - 1] : t) + (x < cols - 1 ? tone[i + 1] : t) +
                   (y > 0 ? tone[i - cols] : t) + (y < rows - 1 ? tone[i + cols] : t);
        let v = t + (t - nb / 4) * 0.9;            // unsharp: etched detail (hair strands, eyes)
        v = (v - 0.5) * contrast + 0.5;           // contrast slider
        v = Math.min(1, Math.max(0, v));
        v = v * v * (3 - 2 * v);                  // S-curve: punchy whites, deep shadows
        if (hasAlpha) {
          const m = mask[i];
          if (m <= 0.12 + cut) continue;          // "Bg cut" trims soft edges of the cut-out
          val[i] = (FLOOR + (1 - FLOOR) * v) * (0.45 + 0.55 * m);
          keep[i] = 1;
        } else {
          if (lum[i] < cut) continue;             // plain photo: "Bg cut" drops dark pixels
          v = Math.pow(v, 0.8);
          if (v > 0.06) { val[i] = v; keep[i] = 1; }
        }
      }

      const idx = [];
      for (let i = 0; i < total; i++) if (keep[i]) idx.push(i);
      count = idx.length;

      tx = new Float32Array(count); ty = new Float32Array(count);
      px = new Float32Array(count); py = new Float32Array(count);
      vx = new Float32Array(count); vy = new Float32Array(count);
      sx = new Float32Array(count); sy = new Float32Array(count);
      bri = new Float32Array(count); delay = new Float32Array(count);
      flick = new Int8Array(count); born = new Uint8Array(count);

      // reveal origin = top of the subject (first bright row), like the reel
      let topY = rows, sumX = 0, nTop = 0;
      for (let k = 0; k < count; k++) {
        const y = (idx[k] / cols) | 0;
        if (y < topY) topY = y;
      }
      for (let k = 0; k < count; k++) {
        const y = (idx[k] / cols) | 0, x = idx[k] % cols;
        if (y < topY + rows * 0.08) { sumX += x; nTop++; }
      }
      revealOrigin.x = (nTop ? sumX / nTop : cols / 2) * cellW;
      revealOrigin.y = topY * cellH;

      // face focus = brightness-weighted centroid of the upper part of the subject
      let fx = 0, fy = 0, fw = 0;
      const faceBand = topY + (rows - topY) * 0.45;
      for (let k = 0; k < count; k++) {
        const y = (idx[k] / cols) | 0, x = idx[k] % cols;
        if (y < faceBand) { const w = Math.pow(val[idx[k]], 3); fx += x * w; fy += y * w; fw += w; }
      }
      faceFocus.x = (fw ? fx / fw : cols / 2) * cellW;
      faceFocus.y = (fw ? fy / fw : rows / 3) * cellH;

      let maxD = 1;
      for (let k = 0; k < count; k++) {
        const i = idx[k], x = (i % cols) * cellW + cellW / 2, y = ((i / cols) | 0) * cellH + cellH / 2;
        tx[k] = x; ty[k] = y; bri[k] = Math.min(1, val[i]);
        const d = Math.hypot((x - revealOrigin.x) * 0.8, y - revealOrigin.y);
        delay[k] = d; if (d > maxD) maxD = d;
      }
      for (let k = 0; k < count; k++) {
        // dissolve front spreading down from the head, with noisy edges
        delay[k] = (delay[k] / maxD) * 3.2 + Math.random() * 0.9 * (0.4 + delay[k] / maxD);
        // particles drift in from a scattered cloud above/around their spot
        const a = Math.random() * Math.PI * 2, r = (0.5 + Math.random()) * worldH * 0.06;
        sx[k] = tx[k] + Math.cos(a) * r;
        sy[k] = ty[k] + Math.sin(a) * r - worldH * 0.03 * Math.random();
        px[k] = sx[k]; py[k] = sy[k];
      }

      computeFit();
      if (!keepIntro) restartIntro();
      else { for (let k = 0; k < count; k++) { px[k] = tx[k]; py[k] = ty[k]; born[k] = 1; } }
    }

    function restartIntro() {
      t0 = performance.now();
      introDone = false;
      zoomed = false;
      cam.s = cam.ts = 1; cam.x = cam.tx = worldW / 2; cam.y = cam.ty = worldH / 2;
      for (let k = 0; k < count; k++) { px[k] = sx[k]; py[k] = sy[k]; vx[k] = vy[k] = 0; born[k] = 0; }
      autoZoomAt = 5.6; // seconds: zoom toward the face after the portrait forms (as in the reel)
    }

    function setZoom(on, fx, fy) {
      zoomed = on;
      if (on) {
        cam.ts = 1.85;
        cam.tx = fx ?? faceFocus.x;
        cam.ty = fy ?? faceFocus.y;
      } else {
        cam.ts = 1; cam.tx = worldW / 2; cam.ty = worldH / 2;
      }
      clampCam();
    }

    function clampCam() {
      const sc = fitScale * cam.ts;
      const halfW = W / 2 / sc, halfH = H / 2 / sc;
      const loX = Math.min(halfW, worldW / 2), hiX = Math.max(worldW - halfW, worldW / 2);
      const loY = Math.min(halfH, worldH / 2), hiY = Math.max(worldH - halfH, worldH / 2);
      cam.tx = Math.min(hiX, Math.max(loX, cam.tx));
      cam.ty = Math.min(hiY, Math.max(loY, cam.ty));
    }

    const easeOut = t => 1 - Math.pow(1 - t, 3);

    // ---------- main loop ----------
    let last = performance.now();
    function frame(now) {
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      const t = (now - t0) / 1000;

      if (autoZoomAt && t > autoZoomAt) { setZoom(true); autoZoomAt = 0; }

      // camera smoothing
      const cs = 1 - Math.pow(0.0009, dt * 0.55);
      cam.s += (cam.ts - cam.s) * cs;
      cam.x += (cam.tx - cam.x) * cs;
      cam.y += (cam.ty - cam.y) * cs;

      const scale = fitScale * cam.s;               // world -> css px
      const ox = W / 2 - cam.x * scale, oy = H / 2 - cam.y * scale;

      // glyph size in device pixels; rebuild atlas when it changes a lot
      const want = Math.max(4, Math.round(cellH * scale * DPR * 1.02));
      if (!atlas || Math.abs(want - glyphPx) / glyphPx > 0.12) buildAtlas(want);

      // mouse in world coords
      const mx = (mouse.x - ox) / scale, my = (mouse.y - oy) / scale;
      const R = 70 / scale, R2 = R * R;
      const hot = mouse.active && !mouse.down && !recording;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cv.width, cv.height);

      const { canvas: ac, gw, gh } = atlas;
      const dw = gw, dh = gh;
      const s = scale * DPR, oX = ox * DPR, oY = oy * DPR;
      const halfW = dw / 2, halfH = dh / 2;
      const cw = cv.width, chh = cv.height;

      // "living" flicker: a few characters change every frame
      const flips = Math.ceil(count * 0.012);
      for (let f = 0; f < flips; f++) {
        const k = (Math.random() * count) | 0;
        flick[k] = (Math.random() * 5 - 2) | 0;
      }

      let allBorn = true;
      const wave = t * 1.6;
      for (let k = 0; k < count; k++) {
        let x, y, alphaT = 1;
        if (!born[k]) {
          const lt = (t - delay[k]) / 1.1;
          if (lt <= 0) { allBorn = false; continue; }
          if (lt >= 1) { born[k] = 1; px[k] = tx[k]; py[k] = ty[k]; vx[k] = vy[k] = 0; x = tx[k]; y = ty[k]; }
          else {
            allBorn = false;
            const e = easeOut(lt);
            x = px[k] = sx[k] + (tx[k] - sx[k]) * e;
            y = py[k] = sy[k] + (ty[k] - sy[k]) * e;
            alphaT = lt;
          }
        }
        let lvl = 0;
        if (born[k]) {
          // spring back to home + subtle breathing drift
          let ax = (tx[k] - px[k]) * 0.06, ay = (ty[k] - py[k]) * 0.06;
          if (hot) {
            const dx = px[k] - mx, dy = py[k] - my, d2 = dx * dx + dy * dy;
            if (d2 < R2) {
              const d = Math.sqrt(d2) + 1e-4, f = (1 - d / R);
              ax += (dx / d) * f * f * 0.9 * R * 0.1;
              ay += (dy / d) * f * f * 0.9 * R * 0.1;
              lvl = f > 0.55 ? 2 : 1;
            }
          }
          vx[k] = (vx[k] + ax) * 0.82; vy[k] = (vy[k] + ay) * 0.82;
          px[k] += vx[k]; py[k] += vy[k];
          x = px[k]; y = py[k];
        }

        const X = oX + x * s, Y = oY + y * s;
        if (X < -dw || Y < -dh || X > cw + dw || Y > chh + dh) continue;

        // brightness + slow shimmer + flicker
        let b = bri[k] + 0.05 * Math.sin(ty[k] * 0.09 + tx[k] * 0.02 - wave);
        let ci = (b * (N - 1)) | 0;
        ci += flick[k];
        if (ci < 1) ci = 1; else if (ci > N - 1) ci = N - 1;

        if (alphaT < 1) {
          ctx.globalAlpha = alphaT;
          ctx.drawImage(ac, ci * gw, lvl * gh, gw, gh, X - halfW, Y - halfH, dw, dh);
          ctx.globalAlpha = 1;
        } else {
          ctx.drawImage(ac, ci * gw, lvl * gh, gw, gh, X - halfW, Y - halfH, dw, dh);
        }
      }
      if (allBorn) introDone = true;

      raf = requestAnimationFrame(frame);
    }

    // ---------- loading ----------
    function loadImage(src, msg) {
      const im = new Image();
      im.onload = () => { if (disposed) return; img = im; atlas = null; rebuild(); if (msg) toast(msg); };
      im.onerror = () => toast('Could not load that image');
      if (!src.startsWith('data:') && !src.startsWith('blob:')) im.crossOrigin = 'anonymous';
      im.src = src;
    }

    // Uploaded photos go through /api/remove-bg (local AI cut-out with hair refinement)
    // so the portrait floats on pure black like the reel.
    let busy = false;
    async function shrinkForUpload(file, maxSide = 1280) {
      try {
        // imageOrientation applies the EXIF rotation so the pixels are upright
        const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
        const c = document.createElement('canvas');
        c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
        const x = c.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close?.();
        const out = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
        return out || file;
      } catch {
        return file; // e.g. a format the browser can't decode: let the server try
      }
    }
    async function loadFile(file) {
      if (!file || !file.type.startsWith('image/')) { toast('Please choose an image file'); return; }
      if (busy) { toast('Still working on the previous photo…'); return; }
      const removeBg = root.querySelector('#lap-removebg').checked;
      if (!removeBg) { loadImage(URL.createObjectURL(file), 'New photo loaded'); return; }

      busy = true;
      let dots = 0;
      const spin = setInterval(() => {
        dots = (dots + 1) % 4;
        toast('Removing background' + '.'.repeat(dots), 60000);
      }, 350);
      try {
        const body = new FormData();
        // phone photos are often > 4.5 MB (Vercel's upload limit); the server works at
        // max 1024 px anyway, so shrink first.
        body.append('image', await shrinkForUpload(file), 'photo.jpg');
        const res = await fetch('/api/remove-bg', { method: 'POST', body });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
        const blob = await res.blob();
        if (disposed) return;
        loadImage(URL.createObjectURL(blob), 'Background removed');
      } catch (err) {
        console.error('[remove-bg]', err);
        if (!disposed) loadImage(URL.createObjectURL(file), 'Background removal failed, using original photo');
      } finally {
        clearInterval(spin);
        busy = false;
      }
    }

    // ---------- downloads ----------
    // outSize: when set, the canvas renders at a fixed size (e.g. 1080x1920 reel) instead of the window
    let outSize = null;
    let recording = false;

    function stamp() {
      const d = new Date(), p = (v) => String(v).padStart(2, '0');
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    }
    function saveBlob(blob, name) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
    function pickVideoType() {
      const types = [
        ['video/mp4;codecs=avc1.640028', 'mp4'], ['video/mp4;codecs=avc1', 'mp4'], ['video/mp4', 'mp4'],
        ['video/webm;codecs=vp9', 'webm'], ['video/webm;codecs=vp8', 'webm'], ['video/webm', 'webm'],
      ];
      for (const [t, ext] of types) if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return { type: t, ext };
      return null;
    }

    // Re-saves a MediaRecorder recording as a normal (non-fragmented) MP4 with a
    // constant frame rate, so WhatsApp / Instagram read the full duration.
    async function toShareableMp4(blob, { width, height, fps = 30, bitrate = 8_000_000 } = {}) {
      const {
        Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS,
      } = await import('mediabunny');
      // WebCodecs only exists on https/localhost. On the phone over http://192.168.x.x it is
      // missing, so we just rewrite the container (no re-encode) — that alone fixes the
      // duration header that WhatsApp reads.
      const canEncode = typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined';
      const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
      const output = new Output({
        // 'in-memory' puts the index (moov) with the full duration at the start of the file
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        target: new BufferTarget(),
      });
      const conversion = await Conversion.init({
        input,
        output,
        video: canEncode ? {
          codec: 'avc', // H.264, what WhatsApp expects
          frameRate: fps, // constant frame rate instead of the canvas's variable rate
          bitrate,
          keyFrameInterval: 1,
          forceTranscode: true,
          ...(width && height ? { width, height, fit: 'fill' } : {}),
        } : {},
        audio: { discard: true },
      });
      if (!conversion.isValid) {
        throw new Error('Cannot convert video: ' + conversion.discardedTracks.map(t => t.reason).join(', '));
      }
      await conversion.execute();
      return new Blob([output.target.buffer], { type: 'video/mp4' });
    }

    function downloadPNG() {
      cv.toBlob(b => { if (b) { saveBlob(b, `ascii-portrait-${stamp()}.png`); toast('Image saved'); } }, 'image/png');
    }



    // Records the whole intro (particles assembling + zoom), like the reel.
    // Returns { video, videoExt, image, name, fixed } or null. `image` is a PNG of the
    // last frame (the zoomed-in face), taken at the same size as the video.
    async function recordIntro(size) {
      if (recording) return null;
      const vt = pickVideoType();
      if (!vt || !cv.captureStream) { toast('Video recording is not supported in this browser (use Chrome or Edge)', 4000); return null; }
      recording = true;
      closeMenu();
      panel.classList.add('hidden');
      if (size) { outSize = size; resize(); cv.classList.add('lap-fixed'); }
      restartIntro();
      const stream = cv.captureStream(60);
      // even dimensions are required by H.264 when we re-encode below
      const outW = cv.width & ~1, outH = cv.height & ~1;
      const rec = new MediaRecorder(stream, { mimeType: vt.type, videoBitsPerSecond: size ? 16_000_000 : 12_000_000 });
      const chunks = [];
      rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      const done = new Promise(res => { rec.onstop = res; });
      rec.start(250);
      const seconds = 11;
      for (let s = seconds; s > 0 && !disposed; s--) {
        toast(`● Recording… ${s}s`, 1500);
        await new Promise(r => setTimeout(r, 1000));
      }
      rec.stop();
      await done;
      stream.getTracks().forEach(t => t.stop());
      // snapshot of the final frame before the canvas goes back to window size
      const image = await new Promise(r => cv.toBlob(r, 'image/png'));
      if (size) { outSize = null; cv.classList.remove('lap-fixed'); resize(); clampCam(); }
      recording = false;
      if (disposed) return null;
      const raw = new Blob(chunks, { type: vt.type.split(';')[0] });
      const name = `ascii-portrait-${size ? 'reel-' : ''}${stamp()}`;
      // MediaRecorder writes a fragmented file whose header says duration = 0 and with a
      // variable frame rate. WhatsApp/Instagram then treat it as ~1s long and cut it off.
      // Re-save it as a normal MP4 (full-duration header first, constant 30 fps, H.264).
      try {
        toast('Preparing video for sharing…', 60000);
        const fixed = await toShareableMp4(raw, { width: outW, height: outH, bitrate: size ? 10_000_000 : 8_000_000 });
        if (disposed) return null;
        return { video: fixed, videoExt: 'mp4', image, name, fixed: true };
      } catch (err) {
        console.error('MP4 conversion failed, using original recording', err);
        if (disposed) return null;
        return { video: raw, videoExt: vt.ext, image, name, fixed: false };
      }
    }

    async function downloadVideo(size) {
      const r = await recordIntro(size);
      if (!r) return;
      saveBlob(r.video, `${r.name}.${r.videoExt}`);
      toast(r.fixed ? 'Video saved' : 'Video saved (may not share fully on WhatsApp)', r.fixed ? 3000 : 4000);
      wakeUI();
    }

    // ---------- share on WhatsApp: reel video + image + message in one go ----------
    const share = $('share');
    const shareMsg = $('share-msg');
    const shareGo = $('share-go');
    const shareNote = $('share-note');
    let shareFiles = null; // { files: File[], text }

    function openShare() {
      closeMenu();
      shareFiles = null;
      shareGo.textContent = 'Create video + image';
      shareGo.disabled = false;
      shareNote.textContent = 'Records the 9:16 reel and a picture of the final frame, then opens WhatsApp with both and your message.';
      share.classList.add('open');
      shareMsg.focus();
    }
    function closeShare() { share.classList.remove('open'); shareFiles = null; wakeUI(); }

    async function sendToWhatsApp() {
      const text = shareMsg.value.trim();
      const { files } = shareFiles;
      // Web Share with files (Android / iPhone / Windows): WhatsApp gets both media + the text as caption
      if (navigator.canShare && navigator.canShare({ files, text })) {
        try {
          await navigator.share({ files, text });
          closeShare();
          return;
        } catch (err) {
          if (err.name === 'AbortError') return; // user closed the share sheet
          console.error('[share]', err);
        }
      }
      // Fallback (desktop browsers, or the phone over plain http): save both files and
      // open WhatsApp with the message, so the user only has to attach them.
      files.forEach((f, i) => setTimeout(() => saveBlob(f, f.name), i * 400));
      try { await navigator.clipboard?.writeText(text); } catch {}
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
      toast('Files saved — attach them in the WhatsApp chat (message is already filled in)', 6000);
      closeShare();
    }

    shareGo.onclick = async () => {
      if (shareFiles) { sendToWhatsApp(); return; }
      share.classList.remove('open');
      const r = await recordIntro({ w: 1080, h: 1920 });
      if (!r) { wakeUI(); return; }
      shareFiles = {
        files: [
          new File([r.video], `${r.name}.${r.videoExt}`, { type: r.videoExt === 'mp4' ? 'video/mp4' : 'video/webm' }),
          new File([r.image], `${r.name}.png`, { type: 'image/png' }),
        ],
      };
      toast('Ready to share', 2000);
      // sharing needs a fresh tap (browsers block share() long after the click), so ask for one
      shareGo.textContent = 'Send on WhatsApp';
      shareNote.textContent = 'Video + image are ready. Tap to choose the chat.';
      share.classList.add('open');
    };
    $('share-cancel').onclick = closeShare;

    const menu = $('dlmenu');
    function closeMenu() { menu.classList.remove('open'); }
    $('download').onclick = (e) => { e.stopPropagation(); menu.classList.toggle('open'); };
    on(window, 'pointerdown', (e) => { if (!menu.contains(e.target) && e.target !== $('download')) closeMenu(); });
    menu.onclick = (e) => {
      const kind = e.target.closest('button')?.dataset.kind;
      if (!kind) return;
      closeMenu();
      if (kind === 'png') downloadPNG();
      else if (kind === 'video') downloadVideo(null);
      else if (kind === 'reel') downloadVideo({ w: 1080, h: 1920 });
    };
    $('whatsapp').onclick = () => { if (!recording) openShare(); };

    // ---------- events ----------
    on(window, 'resize', () => { if (!outSize) { resize(); clampCam(); } });

    on(cv, 'pointermove', e => {
      mouse.active = true;
      if (mouse.down) {
        const ddx = e.clientX - mouse.lx, ddy = e.clientY - mouse.ly;
        if (Math.abs(ddx) + Math.abs(ddy) > 2) mouse.dragged = true;
        if (mouse.dragged && cam.ts > 1.01) {
          const sc = fitScale * cam.s;
          cam.tx -= ddx / sc; cam.ty -= ddy / sc; cam.x = cam.tx; cam.y = cam.ty;
          clampCam();
          cv.classList.add('grabbing');
        }
      }
      mouse.x = e.clientX; mouse.y = e.clientY; mouse.lx = e.clientX; mouse.ly = e.clientY;
      wakeUI();
    });
    on(cv, 'pointerleave', () => { mouse.active = false; mouse.x = mouse.y = -9999; });
    on(cv, 'pointerdown', e => {
      mouse.down = true; mouse.dragged = false; mouse.lx = e.clientX; mouse.ly = e.clientY;
      cv.setPointerCapture(e.pointerId);
    });
    on(cv, 'pointerup', e => {
      if (recording) { mouse.down = false; return; }
      cv.classList.remove('grabbing');
      if (!mouse.dragged) {
        autoZoomAt = 0;
        const sc = fitScale * cam.s;
        const wx = cam.x + (e.clientX - W / 2) / sc, wy = cam.y + (e.clientY - H / 2) / sc;
        setZoom(!zoomed, wx, wy);
      }
      mouse.down = false;
    });
    on(cv, 'wheel', e => {
      if (recording) return;
      e.preventDefault(); autoZoomAt = 0;
      const sc = fitScale * cam.s;
      const wx = cam.x + (e.clientX - W / 2) / sc, wy = cam.y + (e.clientY - H / 2) / sc;
      const ns = Math.min(5, Math.max(1, cam.ts * Math.exp(-e.deltaY * 0.0015)));
      const nsc = fitScale * ns;
      cam.ts = ns; zoomed = ns > 1.01;
      cam.tx = wx - (e.clientX - W / 2) / nsc; cam.ty = wy - (e.clientY - H / 2) / nsc;
      clampCam();
    }, { passive: false });

    root.querySelector('#lap-replay').onclick = () => restartIntro();
    root.querySelector('#lap-zoom').onclick = () => { autoZoomAt = 0; setZoom(!zoomed); };
    root.querySelector('#lap-file').onchange = e => { loadFile(e.target.files[0]); e.target.value = ''; };
    let uiHidden = false;
    root.querySelector('#lap-hide').onclick = () => { uiHidden = true; panel.classList.add('hidden'); toast('Press H to show controls'); };
    for (const k of ['density', 'contrast', 'cut']) on(ui[k], 'input', () => { atlas = null; rebuild(true); });

    on(window, 'keydown', e => {
      if (recording) return;
      if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
      if (e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'Escape' && share.classList.contains('open')) { closeShare(); return; }
      if (e.key === 'r' || e.key === 'R') restartIntro();
      else if (e.key === ' ') { e.preventDefault(); autoZoomAt = 0; setZoom(!zoomed); }
      else if (e.key === 'h' || e.key === 'H') { uiHidden = !uiHidden; panel.classList.toggle('hidden', uiHidden); }
      else if (e.key === 'f' || e.key === 'F') { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.(); }
    });

    // auto-hide controls while idle (great for screen-recording a reel)
    let idleT;
    function wakeUI() {
      if (uiHidden) return;
      panel.classList.remove('hidden');
      clearTimeout(idleT); idleT = setTimeout(() => { if (!panel.matches(':hover') && !$('dlmenu').classList.contains('open')) panel.classList.add('hidden'); }, 2600);
    }
    on(panel, 'mouseenter', () => clearTimeout(idleT));
    on(panel, 'mouseleave', wakeUI);

    // drag & drop
    const drop = root.querySelector('#lap-drop');
    let dragDepth = 0;
    on(window, 'dragenter', e => { e.preventDefault(); dragDepth++; drop.classList.add('on'); });
    on(window, 'dragleave', e => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('on'); } });
    on(window, 'dragover', e => e.preventDefault());
    on(window, 'drop', e => {
      e.preventDefault(); dragDepth = 0; drop.classList.remove('on');
      loadFile(e.dataTransfer.files[0]);
    });
    // paste an image
    on(window, 'paste', e => {
      const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
      if (item) loadFile(item.getAsFile());
    });

    // ---------- start ----------
    resize();
    const q = new URLSearchParams(location.search).get('img');
    loadImage(q || src);
    wakeUI();
    raf = requestAnimationFrame(t => { last = t; frame(t); });

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      clearTimeout(idleT);
      clearTimeout(toast._t);
      cleanups.forEach((fn) => fn());
    };
  }, [src]);

  return (
    <div ref={rootRef} className="lap-root">
      <canvas className="lap-stage" />

      <div id="lap-panel" className="lap-panel">
        <label className="lap-btn" htmlFor="lap-file" title="Choose a new photo (or drag & drop one anywhere)">
          Change photo
        </label>
        <input id="lap-file" type="file" accept="image/*" />
        <button id="lap-replay" className="lap-btn" title="Replay intro (R)">Replay</button>
        <button id="lap-zoom" className="lap-btn" title="Zoom in / out (Space or click)">Zoom</button>
        <div className="lap-ctl">
          <span>Density</span>
          <input id="lap-density" type="range" min="70" max="240" defaultValue="160" />
        </div>
        <div className="lap-ctl">
          <span>Contrast</span>
          <input id="lap-contrast" type="range" min="50" max="300" defaultValue="150" />
        </div>
        <div className="lap-ctl">
          <span>Bg cut</span>
          <input id="lap-cut" type="range" min="0" max="60" defaultValue="3" />
        </div>
        <label className="lap-check" title="Cut out the person (incl. hair) when you upload a photo">
          <input id="lap-removebg" type="checkbox" defaultChecked />
          Remove BG
        </label>
        <div className="lap-dl">
          <button id="lap-download" className="lap-btn lap-primary" title="Download">Download ▾</button>
          <div id="lap-dlmenu" className="lap-menu">
            <button data-kind="png">Image <span>PNG · current frame</span></button>
            <button data-kind="video">Video <span>intro animation · screen size</span></button>
            <button data-kind="reel">Reel video <span>9:16 · 1080×1920</span></button>
          </div>
        </div>
        <button id="lap-whatsapp" className="lap-btn lap-wa" title="Share reel video + image + message on WhatsApp">
          Share on WhatsApp
        </button>
        <button id="lap-hide" className="lap-btn" title="Hide controls (H)">Hide UI</button>
      </div>
      <div id="lap-share" className="lap-share">
        <div className="lap-share-card">
          <div className="lap-share-title">Share on WhatsApp</div>
          <textarea
            id="lap-share-msg"
            rows={3}
            maxLength={500}
            placeholder="Add a short message…"
            defaultValue="Check out my living ASCII portrait ✨"
          />
          <p id="lap-share-note" className="lap-share-note" />
          <div className="lap-share-row">
            <button id="lap-share-cancel" className="lap-btn">Cancel</button>
            <button id="lap-share-go" className="lap-btn lap-wa">Create video + image</button>
          </div>
        </div>
      </div>
      <div id="lap-drop" className="lap-drop">DROP PHOTO</div>
      <div id="lap-toast" className="lap-toast" />
    </div>
  );
}
