import {
  assertDimension,
  assertPixelBuffer,
  createBufferMemo,
  type PixelBuffer,
} from "./base.ts";
import {
  fromFloatRgba,
  gaussianBlur,
  resizeAreaFloat,
  sobelTensor,
  toFloatRgba,
  toOklabPlanes,
  type FloatRgba,
} from "./float-image.ts";
import { oklabToRgbFloat } from "./quantization.ts";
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
const PIXEL_ART_EXACT_NEIGHBOR_CUTOFF = 0.45;
const FLAT_ART_RATIO_START = 0.45;
const FLAT_ART_SINGLE_PASS_CUTOFF = 0.52;

const rememberKuwahara = createBufferMemo();

/** Fast strided neighbor-flatness check so crisp pixel art & flat cel art aren't over-processed. */
function measureSourceProfile(image: PixelBuffer) {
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
        const maxD = Math.max(
          Math.abs(data[i] - data[j]),
          Math.abs(data[i + 1] - data[j + 1]),
          Math.abs(data[i + 2] - data[j + 2]),
        );
        if (maxD === 0) exact += 1;
        if (maxD <= 3) nearFlat += 1;
      }
    }
  }
  return pairs === 0
    ? { exactNeighborRatio: 0, nearFlatRatio: 0 }
    : { exactNeighborRatio: exact / pairs, nearFlatRatio: nearFlat / pairs };
}

function computeOrientation(img: FloatRgba, sigma: number) {
  const { E, F, G } = sobelTensor([img.r, img.g, img.b], img.w, img.h, sigma);
  const n = img.w * img.h;
  const cosT = new Float32Array(n);
  const sinT = new Float32Array(n);
  const aniso = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const e = E[i];
    const f = F[i];
    const g = G[i];
    const disc = Math.sqrt((e - g) * (e - g) + 4 * f * f);
    const l1 = 0.5 * (e + g + disc);
    const l2 = 0.5 * (e + g - disc);
    aniso[i] = (l1 - l2) / (l1 + l2 + 1e-6);
    const tx = l1 - e;
    const ty = -f;
    const len = Math.hypot(tx, ty);
    cosT[i] = len > 1e-7 ? tx / len : 1;
    sinT[i] = len > 1e-7 ? ty / len : 0;
  }
  return { cosT, sinT, aniso };
}

/**
 * OKLab micro-feature protection mask: detects isolated 1-2 output-pixel landmarks (eyes, lips,
 * specular highlights) via Shi-Tomasi cornerness + luminance/chroma blobs while staying 0 on
 * smooth planes and straight edges.
 */
function computeMicroFeatureMask(img: FloatRgba): Float32Array {
  const { a: srcA, w, h, opaque } = img;
  const { L, A, B } = toOklabPlanes(img);
  const g1 = gaussianBlur(L, w, h, 1.4);
  const g2 = gaussianBlur(L, w, h, 5.0);
  const a1 = gaussianBlur(A, w, h, 1.4);
  const b1 = gaussianBlur(B, w, h, 1.4);
  const a2 = gaussianBlur(A, w, h, 5.0);
  const b2 = gaussianBlur(B, w, h, 5.0);
  const { E, F, G } = sobelTensor([g1], w, h, 2.5);

  const raw = new Float32Array(w * h);
  for (let i = 0; i < raw.length; i++) {
    if (!opaque && srcA[i] <= 1e-4) continue;
    const e = E[i];
    const f = F[i];
    const g = G[i];
    const l2 = Math.max(0, 0.5 * (e + g - Math.sqrt((e - g) * (e - g) + 4 * f * f)));
    const score =
      Math.sqrt(l2) * 5.0 +
      Math.abs(g1[i] - g2[i]) * 2.2 +
      Math.hypot(a1[i] - a2[i], b1[i] - b2[i]) * 4.0;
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
    const { cosT, sinT, aniso } = computeOrientation(cur, KUWAHARA_TENSOR_SIGMA);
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
          const row = Math.max(0, Math.min(h - 1, y + dy)) * w;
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
            const rx = 0.70710678 * (vx - vy);
            const ry = 0.70710678 * (vx + vy);
            const w0 = Math.max(0, vy + zeta - eta * vx * vx);
            const w1 = Math.max(0, ry + zeta - eta * rx * rx);
            const w2 = Math.max(0, -vx + zeta - eta * vy * vy);
            const w3 = Math.max(0, -rx + zeta - eta * ry * ry);
            const w4 = Math.max(0, -vy + zeta - eta * vx * vx);
            const w5 = Math.max(0, -ry + zeta - eta * rx * rx);
            const w6 = Math.max(0, vx + zeta - eta * vy * vy);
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

/** Neutral anti-halo OKLab local clarity plus shadow-safe chroma lift. */
function enhanceAntiHaloClarity(img: FloatRgba, nearFlatRatio: number): FloatRgba {
  const { a: srcA, w, h, opaque } = img;
  const { L, A, B } = toOklabPlanes(img);
  const flatScale = Math.max(0.28, Math.min(1.0, 1.0 - (nearFlatRatio - FLAT_ART_RATIO_START) * 2.2));
  const clarityStrength = CLARITY_AMOUNT * flatScale;
  const sCurve = S_CURVE_AMOUNT * flatScale;
  const satBoost = CHROMA_SAT_BOOST * (0.4 + 0.6 * flatScale);

  const blurL = gaussianBlur(L, w, h, CLARITY_SIGMA);
  const n = w * h;
  const oR = new Float32Array(n);
  const oG = new Float32Array(n);
  const oB = new Float32Array(n);
  const invKnee2 = 1 / (CLARITY_KNEE * CLARITY_KNEE);

  for (let i = 0; i < n; i++) {
    if (!opaque && srcA[i] <= 1e-4) continue;
    const rawDelta = L[i] - blurL[i];
    let delta = rawDelta / (1.0 + rawDelta * rawDelta * invKnee2);
    delta *=
      delta > 0
        ? CLARITY_POS_GAIN * Math.min(1.0, Math.max(0.0, (0.98 - L[i]) * 5.0))
        : CLARITY_NEG_GAIN;
    let nl = Math.max(0, Math.min(1, L[i] + clarityStrength * delta));
    nl = Math.max(0, Math.min(1, nl - sCurve * Math.sin(2 * Math.PI * (nl - 0.5))));
    const chromaGate = Math.min(1.0, Math.max(0, (Math.hypot(A[i], B[i]) - 0.025) / 0.04));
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

  return rememberKuwahara(image, `c5:${workW}x${workH}`, () => {
    const working = resizeAreaFloat(toFloatRgba(image), workW, workH);
    const protect = computeMicroFeatureMask(working);
    const isFlatArt = profile.nearFlatRatio >= FLAT_ART_SINGLE_PASS_CUTOFF;
    const smoothed = anisotropicKuwahara(
      working,
      isFlatArt ? 1 : KUWAHARA_PASSES,
      isFlatArt ? 2.6 : KUWAHARA_RADIUS,
      protect,
    );
    return fromFloatRgba(enhanceAntiHaloClarity(smoothed, profile.nearFlatRatio));
  });
}
