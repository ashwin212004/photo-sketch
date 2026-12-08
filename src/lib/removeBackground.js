// Server-only: high-quality portrait background removal (runs locally, no cloud API).
//
// Pipeline
//  1. ISNet (DIS, Apache-2.0) at 1024x1024       -> detailed alpha (hair strands)
//  2. U2-Net human segmentation                  -> keeps only the person (drops desks, props…)
//  3. Colour guided filter on a thin edge band   -> refines strands; inside of the subject untouched
//  4. Blur-fusion foreground estimation + despill -> no background colour bleeding into hair
//
// Returns a PNG with a real alpha channel.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import * as ort from "onnxruntime-node";

const RELEASES = "https://github.com/danielgatis/rembg/releases/download/v0.0.0/";
const MODELS = {
  // detailed cut-out (hair strands, edges)
  isnet: { file: "isnet-general-use.onnx", size: 1024, mean: [0.5, 0.5, 0.5], std: [1, 1, 1] },
  // person-only mask: used to drop desks, props, name plates, etc.
  human: { file: "u2net_human_seg.onnx", size: 320, mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] },
};
// Locally the models live in ./models. On Vercel (and other serverless hosts) the project
// folder is read-only and the .onnx files are not deployed (they're gitignored), so they
// are downloaded once per server instance into the writable temp folder instead.
const LOCAL_MODEL_DIR = path.join(process.cwd(), "models");
const MODEL_DIR = process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
  ? path.join(os.tmpdir(), "models")
  : LOCAL_MODEL_DIR;
const MAX_SIDE = 1024; // working resolution cap (plenty for the ASCII effect)

const sessions = {};

async function ensureModel(file) {
  const local = path.join(LOCAL_MODEL_DIR, file);
  if (fs.existsSync(local)) return local;
  const target = path.join(MODEL_DIR, file);
  if (fs.existsSync(target)) return target;
  fs.mkdirSync(MODEL_DIR, { recursive: true });
  console.log(`[remove-bg] downloading ${file} (~175 MB, first run only) to ${MODEL_DIR}…`);
  const res = await fetch(RELEASES + file);
  if (!res.ok || !res.body) throw new Error(`Model download failed (${file}): HTTP ${res.status}`);
  const tmp = `${target}.${process.pid}.part`;
  try {
    // stream to disk instead of holding 175 MB in memory (serverless memory is limited)
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  console.log("[remove-bg] saved", target);
  return target;
}

function getSession(name) {
  if (!sessions[name]) {
    sessions[name] = (async () => {
      const file = await ensureModel(MODELS[name].file);
      return ort.InferenceSession.create(file, {
        executionProviders: ["cpu"],
        graphOptimizationLevel: "all",
        enableCpuMemArena: false,
      });
    })().catch((e) => {
      delete sessions[name];
      throw e;
    });
  }
  return sessions[name];
}

/** Run a segmentation model on the W×H RGB buffer, return a W×H mask in 0..1. */
async function predictMask(name, rgb, W, H) {
  const { size, mean, std } = MODELS[name];
  const session = await getSession(name);
  const { data: small } = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } })
    .resize(size, size, { fit: "fill", kernel: "linear" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = size * size;
  const x = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++)
    for (let c = 0; c < 3; c++) x[c * plane + i] = (small[i * 3 + c] / 255 - mean[c]) / std[c];
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, size, size]) });
  const y = out[session.outputNames[0]].data;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < plane; i++) { if (y[i] < mn) mn = y[i]; if (y[i] > mx) mx = y[i]; }
  const m8 = Buffer.alloc(plane);
  for (let i = 0; i < plane; i++) m8[i] = Math.round(((y[i] - mn) / (mx - mn + 1e-8)) * 255);
  const { data } = await sharp(m8, { raw: { width: size, height: size, channels: 1 } })
    .resize(W, H, { fit: "fill", kernel: "linear" })
    .extractChannel(0) // sharp would otherwise expand 1-channel raw to 3 channels
    .raw()
    .toBuffer({ resolveWithObject: true });
  const m = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) m[i] = data[i] / 255;
  return m;
}

// ---------------------------------------------------------------- helpers

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Mean filter over a (2r+1)^2 window, edge-normalised. O(N) per pass. */
function boxMean(src, W, H, r) {
  const tmp = new Float32Array(W * H);
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let sum = 0;
    let lo = 0;
    let hi = -1;
    for (let x = 0; x < W; x++) {
      const nhi = Math.min(W - 1, x + r);
      const nlo = Math.max(0, x - r);
      while (hi < nhi) sum += src[row + ++hi];
      while (lo < nlo) sum -= src[row + lo++];
      tmp[row + x] = sum / (hi - lo + 1);
    }
  }
  for (let x = 0; x < W; x++) {
    let sum = 0;
    let lo = 0;
    let hi = -1;
    for (let y = 0; y < H; y++) {
      const nhi = Math.min(H - 1, y + r);
      const nlo = Math.max(0, y - r);
      while (hi < nhi) sum += tmp[++hi * W + x];
      while (lo < nlo) sum -= tmp[lo++ * W + x];
      out[y * W + x] = sum / (hi - lo + 1);
    }
  }
  return out;
}

const mul = (a, b) => {
  const o = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) o[i] = a[i] * b[i];
  return o;
};

/** Colour guided filter (He et al.) of p guided by RGB planes R,G,B. */
function guidedFilter(R, G, B, p, W, H, r, eps) {
  const n = W * H;
  const bm = (x) => boxMean(x, W, H, r);
  const mR = bm(R), mG = bm(G), mB = bm(B), mp = bm(p);
  const cR = bm(mul(R, p)), cG = bm(mul(G, p)), cB = bm(mul(B, p));
  const vRR = bm(mul(R, R)), vRG = bm(mul(R, G)), vRB = bm(mul(R, B));
  const vGG = bm(mul(G, G)), vGB = bm(mul(G, B)), vBB = bm(mul(B, B));
  const k0 = new Float32Array(n), k1 = new Float32Array(n), k2 = new Float32Array(n), bb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = vRR[i] - mR[i] * mR[i] + eps;
    const b = vRG[i] - mR[i] * mG[i];
    const c = vRB[i] - mR[i] * mB[i];
    const d = vGG[i] - mG[i] * mG[i] + eps;
    const e = vGB[i] - mG[i] * mB[i];
    const f = vBB[i] - mB[i] * mB[i] + eps;
    const x0 = cR[i] - mR[i] * mp[i];
    const x1 = cG[i] - mG[i] * mp[i];
    const x2 = cB[i] - mB[i] * mp[i];
    const A = d * f - e * e, Bc = c * e - b * f, C = b * e - c * d;
    const D = a * f - c * c, E = b * c - a * e, F = a * d - b * b;
    const det = a * A + b * Bc + c * C;
    k0[i] = (A * x0 + Bc * x1 + C * x2) / det;
    k1[i] = (Bc * x0 + D * x1 + E * x2) / det;
    k2[i] = (C * x0 + E * x1 + F * x2) / det;
    bb[i] = mp[i] - k0[i] * mR[i] - k1[i] * mG[i] - k2[i] * mB[i];
  }
  const mk0 = bm(k0), mk1 = bm(k1), mk2 = bm(k2), mbb = bm(bb);
  const q = new Float32Array(n);
  for (let i = 0; i < n; i++) q[i] = clamp01(mk0[i] * R[i] + mk1[i] * G[i] + mk2[i] * B[i] + mbb[i]);
  return q;
}

/** Chamfer (≈Euclidean) distance from each pixel to the nearest pixel where mask is false. */
function distanceInside(mask, W, H) {
  const INF = 1e9, a = 1, d = Math.SQRT2;
  const D = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) D[i] = mask[i] ? INF : 0;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!D[i]) continue;
      let v = D[i];
      if (x > 0) v = Math.min(v, D[i - 1] + a);
      if (y > 0) {
        v = Math.min(v, D[i - W] + a);
        if (x > 0) v = Math.min(v, D[i - W - 1] + d);
        if (x < W - 1) v = Math.min(v, D[i - W + 1] + d);
      }
      D[i] = v;
    }
  for (let y = H - 1; y >= 0; y--)
    for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x;
      if (!D[i]) continue;
      let v = D[i];
      if (x < W - 1) v = Math.min(v, D[i + 1] + a);
      if (y < H - 1) {
        v = Math.min(v, D[i + W] + a);
        if (x < W - 1) v = Math.min(v, D[i + W + 1] + d);
        if (x > 0) v = Math.min(v, D[i + W - 1] + d);
      }
      D[i] = v;
    }
  return D;
}

/** Blur-fusion foreground/background colour estimation (Forte & Pitié 2021). */
function blurFusion(I, F, Bk, alpha, W, H, r) {
  const n = W * H;
  const ba = boxMean(alpha, W, H, r);
  const one = new Float32Array(n);
  for (let i = 0; i < n; i++) one[i] = 1 - alpha[i];
  const Fo = [], Bo = [];
  for (let c = 0; c < 3; c++) {
    const bF = boxMean(mul(F[c], alpha), W, H, r);
    const bB = boxMean(mul(Bk[c], one), W, H, r);
    const f = new Float32Array(n), b = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const fF = bF[i] / (ba[i] + 1e-5);
      const fB = bB[i] / (1 - ba[i] + 1e-5);
      const A = alpha[i];
      f[i] = clamp01(fF + A * (I[c][i] - A * fF - (1 - A) * fB));
      b[i] = fB;
    }
    Fo.push(f);
    Bo.push(b);
  }
  return [Fo, Bo];
}

// ---------------------------------------------------------------- refinement

function refineAlpha(I, a0, human, W, H) {
  const n = W * H;
  const minSide = Math.min(W, H);
  const [R, G, B] = I;

  // 0. keep only the person: drop props / furniture the general model also picked up
  if (human) {
    let area = 0;
    const hm = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (human[i] > 0.5) { hm[i] = 1; area++; }
    if (area > n * 0.02) {
      // gate = person mask grown a little (so hair / loose strands are never clipped), softly feathered
      const notH = new Uint8Array(n);
      for (let i = 0; i < n; i++) notH[i] = 1 - hm[i];
      const dOut = distanceInside(notH, W, H);
      const grow = Math.max(6, Math.round(minSide * 0.035));
      const g = new Float32Array(n);
      for (let i = 0; i < n; i++) g[i] = clamp01(1 - (dOut[i] - grow) / grow);
      const gate = boxMean(g, W, H, Math.max(2, Math.round(grow / 3)));
      for (let i = 0; i < n; i++) a0[i] *= gate[i];
    }
  }

  // 1. guided filter recovers strand-level detail from the coarse mask
  const r = Math.max(3, Math.round(minSide / 110));
  const ag = guidedFilter(R, G, B, a0, W, H, r, 1e-4);

  const hard = new Uint8Array(n);
  const notHard = new Uint8Array(n);
  for (let i = 0; i < n; i++) { hard[i] = a0[i] > 0.5 ? 1 : 0; notHard[i] = 1 - hard[i]; }
  const distIn = distanceInside(hard, W, H);
  const distOut = distanceInside(notHard, W, H);
  const k = Math.max(2, Math.round(minSide * 0.006));
  // definite foreground: well inside the cut-out. definite background: far outside AND model says empty
  const fg = new Uint8Array(n), bg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    fg[i] = distIn[i] > k ? 1 : 0;
    bg[i] = distOut[i] > k * 3 && a0[i] < 0.06 ? 1 : 0;
  }

  const alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = fg[i] ? Math.max(ag[i], a0[i]) : bg[i] ? 0 : Math.max(ag[i], a0[i] * 0.85);
    alpha[i] = clamp01((v - 0.03) / 0.94);
  }

  // 2. edge band only: compare each edge pixel with the nearby fg / bg colours.
  //    (Never applied deep inside the subject, so faces / skin are never eaten.)
  const [Fg1, Bg1] = blurFusion(I, I, I, alpha, W, H, Math.max(16, Math.floor(minSide / 12)));
  const band = k * 3;
  for (let i = 0; i < n; i++) {
    if (bg[i] || fg[i] && distIn[i] > band) continue;
    const d0 = Fg1[0][i] - Bg1[0][i], d1 = Fg1[1][i] - Bg1[1][i], d2 = Fg1[2][i] - Bg1[2][i];
    const dd = d0 * d0 + d1 * d1 + d2 * d2;
    const ac = clamp01(((R[i] - Bg1[0][i]) * d0 + (G[i] - Bg1[1][i]) * d1 + (B[i] - Bg1[2][i]) * d2) / (dd + 1e-3));
    const conf = clamp01((Math.sqrt(dd) - 0.15) / 0.25); // only where fg and bg colours clearly differ
    alpha[i] = clamp01(alpha[i] * (1 - conf) + Math.min(alpha[i], ac + 0.1) * conf);
  }

  // 3. clean foreground colours (no background bleeding into hair)
  let [F, Bk] = blurFusion(I, I, I, alpha, W, H, Math.max(30, Math.floor(minSide / 8)));
  [F] = blurFusion(I, F, Bk, alpha, W, H, Math.max(3, r));

  // despill the dominant background hue (e.g. green foliage) along the edges
  const bgMean = [0, 0, 0];
  let wsum = 0;
  for (let i = 0; i < n; i++) {
    const w = 1 - alpha[i];
    bgMean[0] += Bk[0][i] * w; bgMean[1] += Bk[1][i] * w; bgMean[2] += Bk[2][i] * w; wsum += w;
  }
  for (let c = 0; c < 3; c++) bgMean[c] /= wsum + 1e-3;
  const avg = (bgMean[0] + bgMean[1] + bgMean[2]) / 3;
  const ch = bgMean.indexOf(Math.max(...bgMean));
  if (bgMean[ch] - avg > 0.06) {
    const o1 = (ch + 1) % 3, o2 = (ch + 2) % 3;
    for (let i = 0; i < n; i++)
      if (alpha[i] < 0.9) F[ch][i] = Math.min(F[ch][i], Math.max(F[o1][i], F[o2][i]) + 0.04);
  }
  return { alpha, F };
}

// ---------------------------------------------------------------- public API

/**
 * @param {Buffer} input  any image sharp can read (jpg, png, webp, heic*, …)
 * @returns {Promise<Buffer>} PNG with transparent background
 */
export async function removeBackground(input) {
  const base = sharp(input, { failOn: "none" }).rotate(); // honour EXIF orientation
  const meta = await base.metadata();
  let W = meta.width, H = meta.height;
  if (meta.orientation >= 5) [W, H] = [H, W];
  const scale = Math.min(1, MAX_SIDE / Math.max(W, H));
  W = Math.max(1, Math.round(W * scale));
  H = Math.max(1, Math.round(H * scale));

  const { data: rgb } = await base
    .clone()
    .flatten({ background: "#ffffff" })
    .resize(W, H, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const [a0, human] = await Promise.all([
    predictMask("isnet", rgb, W, H),
    predictMask("human", rgb, W, H).catch((e) => {
      console.warn("[remove-bg] person model unavailable, keeping all objects:", e.message);
      return null;
    }),
  ]);

  const n = W * H;
  const I = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    I[0][i] = rgb[i * 3] / 255;
    I[1][i] = rgb[i * 3 + 1] / 255;
    I[2][i] = rgb[i * 3 + 2] / 255;
  }

  const { alpha, F } = refineAlpha(I, a0, human, W, H);

  const rgba = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    rgba[i * 4] = Math.round(F[0][i] * 255);
    rgba[i * 4 + 1] = Math.round(F[1][i] * 255);
    rgba[i * 4 + 2] = Math.round(F[2][i] * 255);
    rgba[i * 4 + 3] = Math.round(alpha[i] * 255);
  }
  return sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
}

/** Start loading the model in the background (optional warm-up). */
export function warmUp() {
  getSession("isnet").catch(() => {});
  getSession("human").catch(() => {});
}
