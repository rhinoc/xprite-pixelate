import { assertDimension, assertPixelBuffer, clampByte, UINT8_MAX } from "./base.ts";
import type { PixelBuffer } from "./base.ts";
import { resizeNearest } from "./resize.ts";
import type { PixelationSize } from "./types.ts";

const WORKING_SCALE = 4;
const MAX_WORKING_PIXELS = 1_048_576;
const CHANNELS = 4;
const KUWAHARA_RADIUS = 3.4;
const KUWAHARA_ALPHA = 1.0;
const KUWAHARA_SHARPNESS = 8;
const KUWAHARA_TENSOR_SIGMA = 1.5;
const KUWAHARA_PASSES = 2;
const KUWAHARA_SECTORS = 8;
const DETAIL_PROTECT_RADIUS_DROP = 0.62;
const CLARITY_AMOUNT = 0.54;
const CLARITY_SIGMA = 3.2;
const CLARITY_KNEE = 0.14;
const CLARITY_POS_GAIN = 0.72;
const CLARITY_NEG_GAIN = 0.92;
const S_CURVE_AMOUNT = 0.032;
const CHROMA_SAT_BOOST = 0.22;
const CRISP_CHROMA_WEIGHT = 2.2;
const CRISP_SURROUND_CHROMA_WEIGHT = 3.8;
const DEFAULT_CRISP_DETAIL = 50;
const PIXEL_ART_EXACT_NEIGHBOR_CUTOFF = 0.45;
const FLAT_ART_RATIO_START = 0.45;
const FLAT_ART_SINGLE_PASS_CUTOFF = 0.52;
const LANCZOS_LOBES = 3;
const UNSHARP_SIGMA = 0.75;
const UNSHARP_AMOUNT = 0.24;
const MEMO_SIZE = 4;
const MAX_REMEMBERED_PIXELS = 2_097_152;
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const MIX_PRIME = 0x9e3779b1;

interface FloatRgba {
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  a: Float32Array;
  w: number;
  h: number;
  opaque: boolean;
}

interface SourceTextureProfile {
  exactNeighborRatio: number;
  nearFlatRatio: number;
}

const memo: { key: string; result: PixelBuffer }[] = [];

function fingerprint(data: Uint8ClampedArray): string {
  const bytes = data.byteOffset % 4 ? data.slice() : data;
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
  let a = FNV_OFFSET;
  let b = 0;
  for (let i = 0; i < words.length; i++) {
    a = Math.imul(a ^ words[i], FNV_PRIME);
    b = Math.imul(b + words[i], MIX_PRIME) ^ (b >>> 15);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

/** Fast strided sample of neighbor flatness so crisp pixel art & flat cel art don't get over-processed. */
function measureSourceProfile(image: PixelBuffer): SourceTextureProfile {
  const { width: w, height: h, data } = image;
  if (w < 2 || h < 2) return { exactNeighborRatio: 0, nearFlatRatio: 0 };
  const stride = Math.max(1, Math.floor(Math.sqrt((w * h) / 16_384)));
  let exact = 0;
  let nearFlat = 0;
  let pairs = 0;
  for (let y = 0; y < h - 1; y += stride) {
    for (let x = 0; x < w - 1; x += stride) {
      const i = (y * w + x) * CHANNELS;
      if (data[i + 3] < 128) continue;
      for (const j of [i + CHANNELS, i + w * CHANNELS]) {
        if (data[j + 3] < 128) continue;
        pairs += 1;
        const dr = Math.abs(data[i] - data[j]);
        const dg = Math.abs(data[i + 1] - data[j + 1]);
        const db = Math.abs(data[i + 2] - data[j + 2]);
        const maxD = Math.max(dr, dg, db);
        if (maxD === 0) exact += 1;
        if (maxD <= 3) nearFlat += 1;
      }
    }
  }
  if (pairs === 0) return { exactNeighborRatio: 0, nearFlatRatio: 0 };
  return {
    exactNeighborRatio: exact / pairs,
    nearFlatRatio: nearFlat / pairs,
  };
}

const srgbToLin = (v: number): number =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;

const linToSrgb = (v: number): number => {
  const c = Math.max(0, Math.min(1, v));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
};

function rgbToOklabFloat(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLin(r);
  const lg = srgbToLin(g);
  const lb = srgbToLin(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgbFloat(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    linToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function toFloatRgba(image: PixelBuffer): FloatRgba {
  const { width: w, height: h, data } = image;
  const n = w * h;
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  const a = new Float32Array(n);
  let opaque = true;
  for (let i = 0, p = 0; i < n; i++, p += CHANNELS) {
    r[i] = data[p] / UINT8_MAX;
    g[i] = data[p + 1] / UINT8_MAX;
    b[i] = data[p + 2] / UINT8_MAX;
    const alpha = data[p + 3];
    if (alpha !== UINT8_MAX) opaque = false;
    a[i] = alpha / UINT8_MAX;
  }
  return { r, g, b, a, w, h, opaque };
}

function fromFloatRgba(img: FloatRgba): PixelBuffer {
  const n = img.w * img.h;
  const data = new Uint8ClampedArray(n * CHANNELS);
  for (let i = 0, p = 0; i < n; i++, p += CHANNELS) {
    const alpha = clampByte(img.a[i] * UINT8_MAX);
    if (alpha === 0) {
      data[p] = 0;
      data[p + 1] = 0;
      data[p + 2] = 0;
      data[p + 3] = 0;
    } else {
      data[p] = clampByte(img.r[i] * UINT8_MAX);
      data[p + 1] = clampByte(img.g[i] * UINT8_MAX);
      data[p + 2] = clampByte(img.b[i] * UINT8_MAX);
      data[p + 3] = alpha;
    }
  }
  return { width: img.w, height: img.h, data };
}

function resizeAreaFloat(img: FloatRgba, tw: number, th: number): FloatRgba {
  if (img.w === tw && img.h === th) return img;
  const { r, g, b, a, w, h, opaque } = img;
  const oR = new Float32Array(tw * th);
  const oG = new Float32Array(tw * th);
  const oB = new Float32Array(tw * th);
  const oA = new Float32Array(tw * th);
  const sx = w / tw;
  const sy = h / th;
  for (let ty = 0; ty < th; ty++) {
    const y0 = ty * sy;
    const y1 = (ty + 1) * sy;
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(h - 1, Math.floor(y1 - 1e-6));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = tx * sx;
      const x1 = (tx + 1) * sx;
      const ix0 = Math.floor(x0);
      const ix1 = Math.min(w - 1, Math.floor(x1 - 1e-6));
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      let aw = 0;
      for (let y = iy0; y <= iy1; y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        const row = y * w;
        for (let x = ix0; x <= ix1; x++) {
          const wt = (Math.min(x + 1, x1) - Math.max(x, x0)) * wy;
          const p = row + x;
          const alpha = opaque ? 1 : a[p];
          const cw = wt * alpha;
          ar += r[p] * cw;
          ag += g[p] * cw;
          ab += b[p] * cw;
          aa += alpha * wt;
          aw += wt;
        }
      }
      const o = ty * tw + tx;
      oA[o] = aw > 0 ? aa / aw : 0;
      if (aa > 1e-8) {
        oR[o] = ar / aa;
        oG[o] = ag / aa;
        oB[o] = ab / aa;
      }
    }
  }
  return { r: oR, g: oG, b: oB, a: oA, w: tw, h: th, opaque };
}

function gaussianBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const rad = Math.max(1, Math.ceil(sigma * 3));
  const kern = new Float32Array(2 * rad + 1);
  let sum = 0;
  for (let i = -rad; i <= rad; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kern[i + rad] = v;
    sum += v;
  }
  for (let i = 0; i < kern.length; i++) kern[i] /= sum;
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        acc += src[row + Math.max(0, Math.min(w - 1, x + k))] * kern[k + rad];
      }
      tmp[row + x] = acc;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        acc += tmp[Math.max(0, Math.min(h - 1, y + k)) * w + x] * kern[k + rad];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

function computeStructureTensor(img: FloatRgba, sigma: number) {
  const { r, g, b, w, h } = img;
  const n = w * h;
  const E = new Float32Array(n);
  const F = new Float32Array(n);
  const G = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(w - 1, x + 1);
      let ee = 0;
      let ff = 0;
      let gg = 0;
      for (const ch of [r, g, b]) {
        const gx =
          (ch[ym * w + xp] +
            2 * ch[y * w + xp] +
            ch[yp * w + xp] -
            (ch[ym * w + xm] + 2 * ch[y * w + xm] + ch[yp * w + xm])) *
          0.25;
        const gy =
          (ch[yp * w + xm] +
            2 * ch[yp * w + x] +
            ch[yp * w + xp] -
            (ch[ym * w + xm] + 2 * ch[ym * w + x] + ch[ym * w + xp])) *
          0.25;
        ee += gx * gx;
        ff += gx * gy;
        gg += gy * gy;
      }
      const idx = y * w + x;
      E[idx] = ee;
      F[idx] = ff;
      G[idx] = gg;
    }
  }
  const sE = gaussianBlur(E, w, h, sigma);
  const sF = gaussianBlur(F, w, h, sigma);
  const sG = gaussianBlur(G, w, h, sigma);
  const cosT = new Float32Array(n);
  const sinT = new Float32Array(n);
  const aniso = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const e = sE[i];
    const f = sF[i];
    const g_ = sG[i];
    const disc = Math.sqrt((e - g_) * (e - g_) + 4 * f * f);
    const l1 = 0.5 * (e + g_ + disc);
    const l2 = 0.5 * (e + g_ - disc);
    aniso[i] = (l1 - l2) / (l1 + l2 + 1e-6);
    const tx = l1 - e;
    const ty = -f;
    const len = Math.hypot(tx, ty);
    if (len > 1e-7) {
      cosT[i] = tx / len;
      sinT[i] = ty / len;
    } else {
      cosT[i] = 1;
      sinT[i] = 0;
    }
  }
  return { cosT, sinT, aniso };
}

/**
 * Micro-feature protection mask in OKLab: detects isolated 1-2 output-pixel landmarks
 * (eye sclera/pupils, rosy lips, pearl/lantern highlights) via Shi-Tomasi cornerness +
 * luminance/chroma blobs while staying 0 on smooth planes and straight edges.
 */
function computeMicroFeatureMask(img: FloatRgba): Float32Array {
  const { r, g, b, a: srcA, w, h, opaque } = img;
  const n = w * h;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!opaque && srcA[i] <= 1e-4) continue;
    const [l, ca, cb] = rgbToOklabFloat(r[i], g[i], b[i]);
    L[i] = l;
    A[i] = ca;
    B[i] = cb;
  }
  const g1 = gaussianBlur(L, w, h, 1.4);
  const g2 = gaussianBlur(L, w, h, 5.0);
  const a1 = gaussianBlur(A, w, h, 1.4);
  const b1 = gaussianBlur(B, w, h, 1.4);
  const a2 = gaussianBlur(A, w, h, 5.0);
  const b2 = gaussianBlur(B, w, h, 5.0);

  // Compute Shi-Tomasi cornerness on pre-smoothed g1 so 1-2 px hatching/grain is ignored
  // while 4-10 px (1-2.5 output px) focal landmarks like eyes, sclera, lips & pearls stand out.
  const E = new Float32Array(n);
  const F = new Float32Array(n);
  const G = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(w - 1, x + 1);
      const gx =
        (g1[ym * w + xp] +
          2 * g1[y * w + xp] +
          g1[yp * w + xp] -
          g1[ym * w + xm] -
          2 * g1[y * w + xm] -
          g1[yp * w + xm]) *
        0.25;
      const gy =
        (g1[yp * w + xm] +
          2 * g1[yp * w + x] +
          g1[yp * w + xp] -
          g1[ym * w + xm] -
          2 * g1[ym * w + x] -
          g1[ym * w + xp]) *
        0.25;
      const i = y * w + x;
      E[i] = gx * gx;
      F[i] = gx * gy;
      G[i] = gy * gy;
    }
  }
  const tE = gaussianBlur(E, w, h, 2.5);
  const tF = gaussianBlur(F, w, h, 2.5);
  const tG = gaussianBlur(G, w, h, 2.5);

  const raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!opaque && srcA[i] <= 1e-4) continue;
    const e = tE[i];
    const f = tF[i];
    const gv = tG[i];
    const disc = Math.sqrt((e - gv) * (e - gv) + 4 * f * f);
    const l2 = Math.max(0, 0.5 * (e + gv - disc));
    const blobL = Math.abs(g1[i] - g2[i]);
    const blobC = Math.hypot(a1[i] - a2[i], b1[i] - b2[i]);
    const score = Math.sqrt(l2) * 5.0 + blobL * 2.2 + blobC * 4.0;
    raw[i] = Math.min(1.0, Math.max(0, (score - 0.14) / 0.28));
  }
  return gaussianBlur(raw, w, h, 1.5);
}

/** Orientation-aligned 8-sector Anisotropic Kuwahara filter with local micro-feature radius protection. */
function anisotropicKuwahara(
  img: FloatRgba,
  passes: number,
  radius: number,
  protect: Float32Array,
): FloatRgba {
  let cur = img;
  const { w, h, a: srcA, opaque } = img;
  const cosSector = Math.cos(Math.PI / KUWAHARA_SECTORS);
  const invSinSector2 = 1 / Math.sin(Math.PI / KUWAHARA_SECTORS) ** 2;

  const mR = new Float64Array(KUWAHARA_SECTORS);
  const mG = new Float64Array(KUWAHARA_SECTORS);
  const mB = new Float64Array(KUWAHARA_SECTORS);
  const sR = new Float64Array(KUWAHARA_SECTORS);
  const sG = new Float64Array(KUWAHARA_SECTORS);
  const sB = new Float64Array(KUWAHARA_SECTORS);
  const wSum = new Float64Array(KUWAHARA_SECTORS);
  const ws = new Float64Array(KUWAHARA_SECTORS);

  for (let pass = 0; pass < passes; pass++) {
    const { cosT, sinT, aniso } = computeStructureTensor(cur, KUWAHARA_TENSOR_SIGMA);
    const outR = new Float32Array(w * h);
    const outG = new Float32Array(w * h);
    const outB = new Float32Array(w * h);
    const { r: srcR, g: srcG, b: srcB } = cur;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (!opaque && srcA[idx] <= 1e-4) continue;
        const localRadius = Math.max(1.1, radius * (1 - DETAIL_PROTECT_RADIUS_DROP * protect[idx]));
        const zeta = 2.0 / localRadius;
        const eta = (zeta + cosSector) * invSinSector2;
        const A = aniso[idx];
        const aAxis = (localRadius * (KUWAHARA_ALPHA + A)) / KUWAHARA_ALPHA;
        const bAxis = (localRadius * KUWAHARA_ALPHA) / (KUWAHARA_ALPHA + A);
        const c = cosT[idx];
        const s = sinT[idx];
        const maxX = Math.ceil(Math.sqrt(aAxis * aAxis * c * c + bAxis * bAxis * s * s));
        const maxY = Math.ceil(Math.sqrt(aAxis * aAxis * s * s + bAxis * bAxis * c * c));
        const invA = 1 / aAxis;
        const invB = 1 / bAxis;

        mR.fill(0);
        mG.fill(0);
        mB.fill(0);
        sR.fill(0);
        sG.fill(0);
        sB.fill(0);
        wSum.fill(0);

        for (let dy = -maxY; dy <= maxY; dy++) {
          const yy = Math.max(0, Math.min(h - 1, y + dy));
          const row = yy * w;
          for (let dx = -maxX; dx <= maxX; dx++) {
            const vx = (c * dx + s * dy) * invA;
            const vy = (-s * dx + c * dy) * invB;
            const r2 = vx * vx + vy * vy;
            if (r2 > 1.0) continue;

            const p = row + Math.max(0, Math.min(w - 1, x + dx));
            const alphaWeight = opaque ? 1 : srcA[p];
            if (alphaWeight <= 1e-4) continue;

            const cr = srcR[p];
            const cg = srcG[p];
            const cb = srcB[p];
            const gauss = Math.exp(-3.125 * r2) * alphaWeight;

            const w0 = Math.max(0, vy + zeta - eta * vx * vx);
            const w2 = Math.max(0, -vx + zeta - eta * vy * vy);
            const w4 = Math.max(0, -vy + zeta - eta * vx * vx);
            const w6 = Math.max(0, vx + zeta - eta * vy * vy);
            const rx = 0.70710678 * (vx - vy);
            const ry = 0.70710678 * (vx + vy);
            const w1 = Math.max(0, ry + zeta - eta * rx * rx);
            const w3 = Math.max(0, -rx + zeta - eta * ry * ry);
            const w5 = Math.max(0, -ry + zeta - eta * rx * rx);
            const w7 = Math.max(0, rx + zeta - eta * ry * ry);

            ws[0] = w0 * w0;
            ws[1] = w1 * w1;
            ws[2] = w2 * w2;
            ws[3] = w3 * w3;
            ws[4] = w4 * w4;
            ws[5] = w5 * w5;
            ws[6] = w6 * w6;
            ws[7] = w7 * w7;

            for (let k = 0; k < KUWAHARA_SECTORS; k++) {
              const wk = ws[k] * gauss;
              if (wk > 1e-6) {
                wSum[k] += wk;
                mR[k] += wk * cr;
                mG[k] += wk * cg;
                mB[k] += wk * cb;
                sR[k] += wk * cr * cr;
                sG[k] += wk * cg * cg;
                sB[k] += wk * cb * cb;
              }
            }
          }
        }

        let accR = 0;
        let accG = 0;
        let accB = 0;
        let accW = 0;
        for (let k = 0; k < KUWAHARA_SECTORS; k++) {
          if (wSum[k] <= 1e-8) continue;
          const inv = 1 / wSum[k];
          const mr = mR[k] * inv;
          const mg = mG[k] * inv;
          const mb = mB[k] * inv;
          const vr = Math.max(0, sR[k] * inv - mr * mr);
          const vg = Math.max(0, sG[k] * inv - mg * mg);
          const vb = Math.max(0, sB[k] * inv - mb * mb);
          const wk = 1.0 / (1.0 + (Math.sqrt(vr + vg + vb) * 16.0) ** KUWAHARA_SHARPNESS);
          accR += wk * mr;
          accG += wk * mg;
          accB += wk * mb;
          accW += wk;
        }
        outR[idx] = accW > 0 ? accR / accW : srcR[idx];
        outG[idx] = accW > 0 ? accG / accW : srcG[idx];
        outB[idx] = accW > 0 ? accB / accW : srcB[idx];
      }
    }
    cur = { r: outR, g: outG, b: outB, a: srcA, w, h, opaque };
  }
  return cur;
}

/**
 * Neutral anti-halo OKLab local clarity plus shadow-safe chroma lift:
 * - Soft-rolls off large step jumps so outlines never bloom into bright halos;
 * - Applies a gentle symmetric S-curve instead of olive-shifting shadow gamma;
 * - Gates saturation boost by existing chroma and luminance so dark neutral shadows stay clean.
 */
function enhanceAntiHaloClarity(img: FloatRgba, nearFlatRatio: number): FloatRgba {
  const { r, g, b, a: srcA, w, h, opaque } = img;
  const n = w * h;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!opaque && srcA[i] <= 1e-4) continue;
    const [l, ca, cb] = rgbToOklabFloat(r[i], g[i], b[i]);
    L[i] = l;
    A[i] = ca;
    B[i] = cb;
  }
  const flatScale = Math.max(0.28, Math.min(1.0, 1.0 - (nearFlatRatio - FLAT_ART_RATIO_START) * 2.2));
  const clarityStrength = CLARITY_AMOUNT * flatScale;
  const sCurve = S_CURVE_AMOUNT * flatScale;
  const satBoost = CHROMA_SAT_BOOST * (0.4 + 0.6 * flatScale);

  const blurL = gaussianBlur(L, w, h, CLARITY_SIGMA);
  const oR = new Float32Array(n);
  const oG = new Float32Array(n);
  const oB = new Float32Array(n);
  const invKnee2 = 1 / (CLARITY_KNEE * CLARITY_KNEE);

  for (let i = 0; i < n; i++) {
    if (!opaque && srcA[i] <= 1e-4) continue;
    const rawDelta = L[i] - blurL[i];
    let delta = rawDelta / (1.0 + rawDelta * rawDelta * invKnee2);
    if (delta > 0) {
      const headRoom = Math.min(1.0, Math.max(0.0, (0.98 - L[i]) * 5.0));
      delta *= CLARITY_POS_GAIN * headRoom;
    } else {
      delta *= CLARITY_NEG_GAIN;
    }
    let nl = Math.max(0, Math.min(1, L[i] + clarityStrength * delta));
    nl = Math.max(0, Math.min(1, nl - sCurve * Math.sin(2 * Math.PI * (nl - 0.5))));
    const chroma = Math.hypot(A[i], B[i]);
    const chromaGate = Math.min(1.0, Math.max(0, (chroma - 0.025) / 0.04));
    const lumGate = Math.min(1.0, Math.max(0, (nl - 0.22) / 0.3));
    const satScale = 1.0 + satBoost * chromaGate * (0.35 + 0.65 * lumGate);
    const [nr, ng, nb] = oklabToRgbFloat(nl, A[i] * satScale, B[i] * satScale);
    oR[i] = nr;
    oG[i] = ng;
    oB[i] = nb;
  }
  return { r: oR, g: oG, b: oB, a: srcA, w, h, opaque };
}

/**
 * Cel-shading simplification pre-pass for photo/illustration pixelation:
 * downscales to a 4× target working grid, runs detail-protected Anisotropic Kuwahara to flatten
 * hatching/grain while preserving 1-2 px facial/specular landmarks, then applies neutral anti-halo
 * OKLab clarity. Already-crisp flat pixel art is passed through untouched.
 */
export function kuwaharaPrepass(image: PixelBuffer, target: PixelationSize): PixelBuffer {
  assertPixelBuffer(image);
  assertDimension(target.width, "target.width");
  assertDimension(target.height, "target.height");

  const profile = measureSourceProfile(image);
  if (profile.exactNeighborRatio >= PIXEL_ART_EXACT_NEIGHBOR_CUTOFF) {
    return { width: image.width, height: image.height, data: image.data.slice() };
  }

  const scale = Math.min(
    WORKING_SCALE,
    Math.sqrt(MAX_WORKING_PIXELS / (target.width * target.height)),
  );
  const workW = Math.min(image.width, Math.max(target.width, Math.round(target.width * scale)));
  const workH = Math.min(image.height, Math.max(target.height, Math.round(target.height * scale)));

  const key = `c5:${image.width}x${image.height}:${fingerprint(image.data)}:${workW}x${workH}`;
  const hit = memo.find((entry) => entry.key === key);
  if (hit) return { ...hit.result, data: hit.result.data.slice() };

  const working = resizeAreaFloat(toFloatRgba(image), workW, workH);
  const protect = computeMicroFeatureMask(working);
  const isFlatArt = profile.nearFlatRatio >= FLAT_ART_SINGLE_PASS_CUTOFF;
  const passes = isFlatArt ? 1 : KUWAHARA_PASSES;
  const radius = isFlatArt ? 2.6 : KUWAHARA_RADIUS;
  const smoothed = anisotropicKuwahara(working, passes, radius, protect);
  const enhanced = enhanceAntiHaloClarity(smoothed, profile.nearFlatRatio);
  const result = fromFloatRgba(enhanced);

  if (result.width * result.height <= MAX_REMEMBERED_PIXELS) {
    memo.unshift({ key, result: { ...result, data: result.data.slice() } });
    memo.length = Math.min(memo.length, MEMO_SIZE);
  }
  return result;
}

function lanczosKernel(x: number, lobes = LANCZOS_LOBES): number {
  if (x === 0) return 1;
  if (Math.abs(x) >= lobes) return 0;
  const px = Math.PI * x;
  return (Math.sin(px) / px) * (Math.sin(px / lobes) / (px / lobes));
}

/** Anti-ringing unsharp mask: sharpens slopes while strictly clamping each pixel to its 3×3 min/max. */
function unsharpAntiRinging(img: FloatRgba): FloatRgba {
  const { r, g, b, a: srcA, w, h, opaque } = img;
  const br = gaussianBlur(r, w, h, UNSHARP_SIGMA);
  const bg = gaussianBlur(g, w, h, UNSHARP_SIGMA);
  const bb = gaussianBlur(b, w, h, UNSHARP_SIGMA);
  const n = w * h;
  const oR = new Float32Array(n);
  const oG = new Float32Array(n);
  const oB = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!opaque && srcA[i] <= 1e-4) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(w - 1, x + 1);
      let minR = 1;
      let maxR = 0;
      let minG = 1;
      let maxG = 0;
      let minB = 1;
      let maxB = 0;
      for (let yy = y0; yy <= y1; yy++) {
        const row = yy * w;
        for (let xx = x0; xx <= x1; xx++) {
          const p = row + xx;
          if (!opaque && srcA[p] <= 1e-4) continue;
          if (r[p] < minR) minR = r[p];
          if (r[p] > maxR) maxR = r[p];
          if (g[p] < minG) minG = g[p];
          if (g[p] > maxG) maxG = g[p];
          if (b[p] < minB) minB = b[p];
          if (b[p] > maxB) maxB = b[p];
        }
      }
      const sr = r[i] + UNSHARP_AMOUNT * (r[i] - br[i]);
      const sg = g[i] + UNSHARP_AMOUNT * (g[i] - bg[i]);
      const sb = b[i] + UNSHARP_AMOUNT * (b[i] - bb[i]);
      oR[i] = Math.max(minR, Math.min(maxR, sr));
      oG[i] = Math.max(minG, Math.min(maxG, sg));
      oB[i] = Math.max(minB, Math.min(maxB, sb));
    }
  }
  return { r: oR, g: oG, b: oB, a: srcA, w, h, opaque };
}

/**
 * Alpha-aware separable Lanczos-3 resampler with anti-ringing clamping:
 * each output pixel is clamped to its local source footprint's min/max RGB so negative filter
 * lobes never introduce bright or dark overshoot halos along hard outlines.
 */
export function resizeLanczos(
  image: PixelBuffer,
  width: number,
  height: number,
  sharpen = false,
): PixelBuffer {
  assertPixelBuffer(image);
  assertDimension(width, "width");
  assertDimension(height, "height");
  const src = toFloatRgba(image);
  const { r, g, b, a, w, h, opaque } = src;

  const tmpR = new Float32Array(width * h);
  const tmpG = new Float32Array(width * h);
  const tmpB = new Float32Array(width * h);
  const tmpA = new Float32Array(width * h);
  const tmpMinR = new Float32Array(width * h);
  const tmpMaxR = new Float32Array(width * h);
  const tmpMinG = new Float32Array(width * h);
  const tmpMaxG = new Float32Array(width * h);
  const tmpMinB = new Float32Array(width * h);
  const tmpMaxB = new Float32Array(width * h);

  const scaleX = w / width;
  const supportX = Math.max(1, scaleX);
  const radX = LANCZOS_LOBES * supportX;
  const boundRadX = Math.max(1, supportX);

  for (let x = 0; x < width; x++) {
    const cx = (x + 0.5) * scaleX - 0.5;
    const x0 = Math.max(0, Math.floor(cx - radX));
    const x1 = Math.min(w - 1, Math.ceil(cx + radX));
    const bx0 = Math.max(0, Math.floor(cx - boundRadX));
    const bx1 = Math.min(w - 1, Math.ceil(cx + boundRadX));
    const ws = new Float32Array(x1 - x0 + 1);
    let wsum = 0;
    for (let sx = x0; sx <= x1; sx++) {
      const wk = lanczosKernel((sx - cx) / supportX);
      ws[sx - x0] = wk;
      wsum += wk;
    }
    const invW = wsum !== 0 ? 1 / wsum : 1;
    for (let y = 0; y < h; y++) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      let mnR = 1;
      let mxR = 0;
      let mnG = 1;
      let mxG = 0;
      let mnB = 1;
      let mxB = 0;
      let hasVisible = false;
      const row = y * w;
      for (let sx = x0; sx <= x1; sx++) {
        const wk = ws[sx - x0] * invW;
        const p = row + sx;
        const alpha = opaque ? 1 : a[p];
        ar += r[p] * alpha * wk;
        ag += g[p] * alpha * wk;
        ab += b[p] * alpha * wk;
        aa += alpha * wk;
        if (sx >= bx0 && sx <= bx1 && alpha > 1e-4) {
          hasVisible = true;
          if (r[p] < mnR) mnR = r[p];
          if (r[p] > mxR) mxR = r[p];
          if (g[p] < mnG) mnG = g[p];
          if (g[p] > mxG) mxG = g[p];
          if (b[p] < mnB) mnB = b[p];
          if (b[p] > mxB) mxB = b[p];
        }
      }
      const o = y * width + x;
      tmpR[o] = ar;
      tmpG[o] = ag;
      tmpB[o] = ab;
      tmpA[o] = aa;
      tmpMinR[o] = hasVisible ? mnR : 0;
      tmpMaxR[o] = hasVisible ? mxR : 1;
      tmpMinG[o] = hasVisible ? mnG : 0;
      tmpMaxG[o] = hasVisible ? mxG : 1;
      tmpMinB[o] = hasVisible ? mnB : 0;
      tmpMaxB[o] = hasVisible ? mxB : 1;
    }
  }

  const oR = new Float32Array(width * height);
  const oG = new Float32Array(width * height);
  const oB = new Float32Array(width * height);
  const oA = new Float32Array(width * height);
  const scaleY = h / height;
  const supportY = Math.max(1, scaleY);
  const radY = LANCZOS_LOBES * supportY;
  const boundRadY = Math.max(1, supportY);

  for (let y = 0; y < height; y++) {
    const cy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.floor(cy - radY));
    const y1 = Math.min(h - 1, Math.ceil(cy + radY));
    const by0 = Math.max(0, Math.floor(cy - boundRadY));
    const by1 = Math.min(h - 1, Math.ceil(cy + boundRadY));
    const ws = new Float32Array(y1 - y0 + 1);
    let wsum = 0;
    for (let sy = y0; sy <= y1; sy++) {
      const wk = lanczosKernel((sy - cy) / supportY);
      ws[sy - y0] = wk;
      wsum += wk;
    }
    const invW = wsum !== 0 ? 1 / wsum : 1;
    for (let x = 0; x < width; x++) {
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      let mnR = 1;
      let mxR = 0;
      let mnG = 1;
      let mxG = 0;
      let mnB = 1;
      let mxB = 0;
      let hasBound = false;
      for (let sy = y0; sy <= y1; sy++) {
        const wk = ws[sy - y0] * invW;
        const o = sy * width + x;
        ar += tmpR[o] * wk;
        ag += tmpG[o] * wk;
        ab += tmpB[o] * wk;
        aa += tmpA[o] * wk;
        if (sy >= by0 && sy <= by1 && (opaque || tmpA[o] > 1e-4)) {
          hasBound = true;
          if (tmpMinR[o] < mnR) mnR = tmpMinR[o];
          if (tmpMaxR[o] > mxR) mxR = tmpMaxR[o];
          if (tmpMinG[o] < mnG) mnG = tmpMinG[o];
          if (tmpMaxG[o] > mxG) mxG = tmpMaxG[o];
          if (tmpMinB[o] < mnB) mnB = tmpMinB[o];
          if (tmpMaxB[o] > mxB) mxB = tmpMaxB[o];
        }
      }
      const outIdx = y * width + x;
      const clampedA = opaque ? 1 : Math.max(0, Math.min(1, aa));
      oA[outIdx] = clampedA;
      if (clampedA > 1e-4 && (opaque || aa > 1e-4)) {
        const invA = opaque ? 1 : 1 / aa;
        const vr = Math.max(0, Math.min(1, ar * invA));
        const vg = Math.max(0, Math.min(1, ag * invA));
        const vb = Math.max(0, Math.min(1, ab * invA));
        if (hasBound) {
          oR[outIdx] = Math.max(mnR, Math.min(mxR, vr));
          oG[outIdx] = Math.max(mnG, Math.min(mxG, vg));
          oB[outIdx] = Math.max(mnB, Math.min(mxB, vb));
        } else {
          oR[outIdx] = vr;
          oG[outIdx] = vg;
          oB[outIdx] = vb;
        }
      }
    }
  }

  const resampled: FloatRgba = { r: oR, g: oG, b: oB, a: oA, w: width, h: height, opaque };
  return fromFloatRgba(sharpen ? unsharpAntiRinging(resampled) : resampled);
}

/**
 * Surround-contrast 2-means non-AA downsampler (C5):
 * Splits each output cell in OKLab into two colour clusters instead of averaging across boundaries:
 * - On straight edges, the dominant side wins cleanly with zero anti-aliased grey halo;
 * - On thin bright (eye sclera, pearl, lantern), dark (pupil, ink line), or high-chroma (lips,
 *   iris, red seal) micro-features, the higher OKLab ΔE against the 3×3 cell surround wins cleanly.
 * `detailStrength` (0-100, default 50) tunes the trade-off between clean flat clusters (0) and
 * aggressive 1 px thin-line / micro-detail preservation (100).
 */
export function resizeCrisp2Means(
  image: PixelBuffer,
  width: number,
  height: number,
  detailStrength = DEFAULT_CRISP_DETAIL,
): PixelBuffer {
  assertPixelBuffer(image);
  assertDimension(width, "width");
  assertDimension(height, "height");
  if (image.width <= width && image.height <= height) {
    return resizeNearest(image, width, height);
  }
  const t = Math.max(0, Math.min(1, detailStrength / 100));
  const surroundGain = 1.4 + 3.2 * t;
  const countExponent = 0.92 - 0.16 * t;
  const minFeatureRatio = 0.28 - 0.12 * t;
  const splitThreshold = 0.07 - 0.035 * t;

  // Cap working grid at 4× target so direct calls on huge photos stay fast and well-conditioned.
  const maxWorkW = Math.max(width, width * WORKING_SCALE);
  const maxWorkH = Math.max(height, height * WORKING_SCALE);
  const floatSrc = toFloatRgba(image);
  const working =
    floatSrc.w > maxWorkW || floatSrc.h > maxWorkH
      ? resizeAreaFloat(
          floatSrc,
          Math.min(floatSrc.w, maxWorkW),
          Math.min(floatSrc.h, maxWorkH),
        )
      : floatSrc;

  const { r, g, b, a, w, h, opaque } = working;
  const n = w * h;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!opaque && a[i] <= 0.5) continue;
    const [l, ca, cb] = rgbToOklabFloat(r[i], g[i], b[i]);
    L[i] = l;
    A[i] = ca;
    B[i] = cb;
  }

  const sx = w / width;
  const sy = h / height;
  const bgSigma = Math.max(1.2, ((sx + sy) * 0.5) * 1.125);
  let Lbg = gaussianBlur(L, w, h, bgSigma);
  let Abg = gaussianBlur(A, w, h, bgSigma);
  let Bbg = gaussianBlur(B, w, h, bgSigma);
  if (!opaque) {
    // Normalize surround blur by visible-pixel weight so transparent pixels (L=0) never act
    // like a fake black surround that suppresses dark outer outlines on transparent sprites.
    const visMask = new Float32Array(n);
    for (let i = 0; i < n; i++) if (a[i] > 0.5) visMask[i] = 1;
    const wBg = gaussianBlur(visMask, w, h, bgSigma);
    const nL = new Float32Array(n);
    const nA = new Float32Array(n);
    const nB = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (wBg[i] > 1e-4) {
        const inv = 1 / wBg[i];
        nL[i] = Lbg[i] * inv;
        nA[i] = Abg[i] * inv;
        nB[i] = Bbg[i] * inv;
      }
    }
    Lbg = nL;
    Abg = nA;
    Bbg = nB;
  }

  const out = new Uint8ClampedArray(width * height * CHANNELS);
  const pts: number[] = [];

  for (let gy = 0; gy < height; gy++) {
    const y0 = Math.floor(gy * sy);
    const y1 = Math.min(h, Math.max(y0 + 1, Math.ceil((gy + 1) * sy)));
    for (let gx = 0; gx < width; gx++) {
      const x0 = Math.floor(gx * sx);
      const x1 = Math.min(w, Math.max(x0 + 1, Math.ceil((gx + 1) * sx)));
      pts.length = 0;
      let total = 0;
      let sBgL = 0;
      let sBgA = 0;
      let sBgB = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const idx = row + x;
          total += 1;
          if (!opaque && a[idx] <= 0.5) continue;
          pts.push(idx);
          sBgL += Lbg[idx];
          sBgA += Abg[idx];
          sBgB += Bbg[idx];
        }
      }

      const oi = (gy * width + gx) * CHANNELS;
      const visible = pts.length;
      if (visible === 0 || (!opaque && visible * 2 < total)) {
        out[oi] = 0;
        out[oi + 1] = 0;
        out[oi + 2] = 0;
        out[oi + 3] = 0;
        continue;
      }

      if (visible === 1) {
        const p = pts[0];
        out[oi] = clampByte(r[p] * UINT8_MAX);
        out[oi + 1] = clampByte(g[p] * UINT8_MAX);
        out[oi + 2] = clampByte(b[p] * UINT8_MAX);
        out[oi + 3] = UINT8_MAX;
        continue;
      }

      const bgL = sBgL / visible;
      const bgA = sBgA / visible;
      const bgB = sBgB / visible;

      // Seed 2-means with the two farthest visible pixels in chroma-weighted OKLab.
      let pA = pts[0];
      let maxD0 = -1;
      for (let k = 0; k < visible; k++) {
        const i = pts[k];
        const dl = L[i] - bgL;
        const da = A[i] - bgA;
        const db = B[i] - bgB;
        const d = dl * dl + CRISP_CHROMA_WEIGHT * (da * da + db * db);
        if (d > maxD0) {
          maxD0 = d;
          pA = i;
        }
      }
      let pB = pts[0];
      let maxD1 = -1;
      const lA = L[pA];
      const aA = A[pA];
      const bA = B[pA];
      for (let k = 0; k < visible; k++) {
        const i = pts[k];
        const dl = L[i] - lA;
        const da = A[i] - aA;
        const db = B[i] - bA;
        const d = dl * dl + CRISP_CHROMA_WEIGHT * (da * da + db * db);
        if (d > maxD1) {
          maxD1 = d;
          pB = i;
        }
      }

      let chosenL: number;
      let chosenA: number;
      let chosenB: number;
      if (Math.sqrt(maxD1) < splitThreshold) {
        let sl = 0;
        let sa = 0;
        let sb = 0;
        for (let k = 0; k < visible; k++) {
          const i = pts[k];
          sl += L[i];
          sa += A[i];
          sb += B[i];
        }
        chosenL = sl / visible;
        chosenA = sa / visible;
        chosenB = sb / visible;
      } else {
        let c0L = L[pA];
        let c0A = A[pA];
        let c0B = B[pA];
        let c1L = L[pB];
        let c1A = A[pB];
        let c1B = B[pB];
        let n0 = 0;
        let n1 = 0;
        for (let iter = 0; iter < 3; iter++) {
          let s0L = 0;
          let s0A = 0;
          let s0B = 0;
          let s1L = 0;
          let s1A = 0;
          let s1B = 0;
          n0 = 0;
          n1 = 0;
          for (let k = 0; k < visible; k++) {
            const i = pts[k];
            const d0 =
              (L[i] - c0L) ** 2 + CRISP_CHROMA_WEIGHT * ((A[i] - c0A) ** 2 + (B[i] - c0B) ** 2);
            const d1 =
              (L[i] - c1L) ** 2 + CRISP_CHROMA_WEIGHT * ((A[i] - c1A) ** 2 + (B[i] - c1B) ** 2);
            if (d0 <= d1) {
              s0L += L[i];
              s0A += A[i];
              s0B += B[i];
              n0 += 1;
            } else {
              s1L += L[i];
              s1A += A[i];
              s1B += B[i];
              n1 += 1;
            }
          }
          if (n0 > 0) {
            c0L = s0L / n0;
            c0A = s0A / n0;
            c0B = s0B / n0;
          }
          if (n1 > 0) {
            c1L = s1L / n1;
            c1A = s1A / n1;
            c1B = s1B / n1;
          }
        }
        const dev0 = Math.sqrt(
          (c0L - bgL) ** 2 + CRISP_SURROUND_CHROMA_WEIGHT * ((c0A - bgA) ** 2 + (c0B - bgB) ** 2),
        );
        const dev1 = Math.sqrt(
          (c1L - bgL) ** 2 + CRISP_SURROUND_CHROMA_WEIGHT * ((c1A - bgA) ** 2 + (c1B - bgB) ** 2),
        );
        const minFeaturePixels = Math.max(1, Math.round(visible * minFeatureRatio));
        const eff0 =
          n0 >= minFeaturePixels ? n0 ** countExponent * (1 + surroundGain * dev0) : n0 * 0.4;
        const eff1 =
          n1 >= minFeaturePixels ? n1 ** countExponent * (1 + surroundGain * dev1) : n1 * 0.4;
        if (eff0 >= eff1) {
          chosenL = c0L;
          chosenA = c0A;
          chosenB = c0B;
        } else {
          chosenL = c1L;
          chosenA = c1A;
          chosenB = c1B;
        }
      }

      const [or, og, ob] = oklabToRgbFloat(chosenL, chosenA, chosenB);
      out[oi] = clampByte(or * UINT8_MAX);
      out[oi + 1] = clampByte(og * UINT8_MAX);
      out[oi + 2] = clampByte(ob * UINT8_MAX);
      out[oi + 3] = UINT8_MAX;
    }
  }

  return { width, height, data: out };
}
