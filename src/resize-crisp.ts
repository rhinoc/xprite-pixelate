import { assertDimension, assertPixelBuffer, clampByte, UINT8_MAX, type PixelBuffer } from "./base.ts";
import { gaussianBlur, resizeAreaFloat, toFloatRgba, toOklabPlanes } from "./float-image.ts";
import { oklabToRgbFloat } from "./quantization.ts";
import { resizeNearest } from "./resize.ts";

const WORKING_SCALE = 4;
const CHANNELS = 4;
const CRISP_CHROMA_WEIGHT = 2.2;
const CRISP_SURROUND_CHROMA_WEIGHT = 3.8;
const DEFAULT_CRISP_DETAIL = 50;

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

  const maxWorkW = Math.max(width, width * WORKING_SCALE);
  const maxWorkH = Math.max(height, height * WORKING_SCALE);
  const floatSrc = toFloatRgba(image);
  const working =
    floatSrc.w > maxWorkW || floatSrc.h > maxWorkH
      ? resizeAreaFloat(floatSrc, Math.min(floatSrc.w, maxWorkW), Math.min(floatSrc.h, maxWorkH))
      : floatSrc;

  const { r, g, b, a, w, h, opaque } = working;
  const { L, A, B } = toOklabPlanes(working, 0.5);

  const sx = w / width;
  const sy = h / height;
  const bgSigma = Math.max(1.2, ((sx + sy) * 0.5) * 1.125);
  let Lbg = gaussianBlur(L, w, h, bgSigma);
  let Abg = gaussianBlur(A, w, h, bgSigma);
  let Bbg = gaussianBlur(B, w, h, bgSigma);
  if (!opaque) {
    // Normalize surround blur by visible-pixel weight so transparent pixels (L=0) never act
    // like a fake black surround that suppresses dark outer outlines on transparent sprites.
    const n = w * h;
    const visMask = new Float32Array(n);
    for (let i = 0; i < n; i++) if (a[i] > 0.5) visMask[i] = 1;
    const wBg = gaussianBlur(visMask, w, h, bgSigma);
    for (let i = 0; i < n; i++) {
      const inv = wBg[i] > 1e-4 ? 1 / wBg[i] : 0;
      Lbg[i] *= inv;
      Abg[i] *= inv;
      Bbg[i] *= inv;
    }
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
      if (visible === 0 || (!opaque && visible * 2 < total)) continue;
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
        const d =
          (L[i] - bgL) ** 2 + CRISP_CHROMA_WEIGHT * ((A[i] - bgA) ** 2 + (B[i] - bgB) ** 2);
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
        const d = (L[i] - lA) ** 2 + CRISP_CHROMA_WEIGHT * ((A[i] - aA) ** 2 + (B[i] - bA) ** 2);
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
