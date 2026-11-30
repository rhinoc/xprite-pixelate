import { assertDimension, assertPixelBuffer, type PixelBuffer } from "./base.ts";
import { fromFloatRgba, gaussianBlur, toFloatRgba, type FloatRgba } from "./float-image.ts";

const LANCZOS_LOBES = 3;
const UNSHARP_SIGMA = 0.75;
const UNSHARP_AMOUNT = 0.24;

function lanczosKernel(x: number): number {
  if (x === 0) return 1;
  if (Math.abs(x) >= LANCZOS_LOBES) return 0;
  const px = Math.PI * x;
  return (Math.sin(px) / px) * (Math.sin(px / LANCZOS_LOBES) / (px / LANCZOS_LOBES));
}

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
      let minR = 1, maxR = 0, minG = 1, maxG = 0, minB = 1, maxB = 0;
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
      oR[i] = Math.max(minR, Math.min(maxR, r[i] + UNSHARP_AMOUNT * (r[i] - br[i])));
      oG[i] = Math.max(minG, Math.min(maxG, g[i] + UNSHARP_AMOUNT * (g[i] - bg[i])));
      oB[i] = Math.max(minB, Math.min(maxB, b[i] + UNSHARP_AMOUNT * (b[i] - bb[i])));
    }
  }
  return { r: oR, g: oG, b: oB, a: srcA, w, h, opaque };
}

/**
 * Alpha-aware separable Lanczos-3 resampler with anti-ringing clamping:
 * each output pixel is clamped to its local source footprint's min/max RGB so negative filter
 * lobes never introduce overshoot halos along hard outlines.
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
  const { r, g, b, a, w, h, opaque } = toFloatRgba(image);

  const tmpSize = width * h;
  const tmpR = new Float32Array(tmpSize);
  const tmpG = new Float32Array(tmpSize);
  const tmpB = new Float32Array(tmpSize);
  const tmpA = new Float32Array(tmpSize);
  const tmpMinR = new Float32Array(tmpSize);
  const tmpMaxR = new Float32Array(tmpSize);
  const tmpMinG = new Float32Array(tmpSize);
  const tmpMaxG = new Float32Array(tmpSize);
  const tmpMinB = new Float32Array(tmpSize);
  const tmpMaxB = new Float32Array(tmpSize);

  const scaleX = w / width;
  const supportX = Math.max(1, scaleX);
  const radX = LANCZOS_LOBES * supportX;
  for (let x = 0; x < width; x++) {
    const cx = (x + 0.5) * scaleX - 0.5;
    const x0 = Math.max(0, Math.floor(cx - radX));
    const x1 = Math.min(w - 1, Math.ceil(cx + radX));
    const bx0 = Math.max(0, Math.floor(cx - supportX));
    const bx1 = Math.min(w - 1, Math.ceil(cx + supportX));
    const ws = new Float32Array(x1 - x0 + 1);
    let wsum = 0;
    for (let sx = x0; sx <= x1; sx++) {
      const wk = lanczosKernel((sx - cx) / supportX);
      ws[sx - x0] = wk;
      wsum += wk;
    }
    const invW = wsum !== 0 ? 1 / wsum : 1;
    for (let y = 0; y < h; y++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;
      let mnR = 1, mxR = 0, mnG = 1, mxG = 0, mnB = 1, mxB = 0;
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

  const outSize = width * height;
  const oR = new Float32Array(outSize);
  const oG = new Float32Array(outSize);
  const oB = new Float32Array(outSize);
  const oA = new Float32Array(outSize);
  const scaleY = h / height;
  const supportY = Math.max(1, scaleY);
  const radY = LANCZOS_LOBES * supportY;
  for (let y = 0; y < height; y++) {
    const cy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.floor(cy - radY));
    const y1 = Math.min(h - 1, Math.ceil(cy + radY));
    const by0 = Math.max(0, Math.floor(cy - supportY));
    const by1 = Math.min(h - 1, Math.ceil(cy + supportY));
    const ws = new Float32Array(y1 - y0 + 1);
    let wsum = 0;
    for (let sy = y0; sy <= y1; sy++) {
      const wk = lanczosKernel((sy - cy) / supportY);
      ws[sy - y0] = wk;
      wsum += wk;
    }
    const invW = wsum !== 0 ? 1 / wsum : 1;
    for (let x = 0; x < width; x++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;
      let mnR = 1, mxR = 0, mnG = 1, mxG = 0, mnB = 1, mxB = 0;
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
        oR[outIdx] = hasBound ? Math.max(mnR, Math.min(mxR, vr)) : vr;
        oG[outIdx] = hasBound ? Math.max(mnG, Math.min(mxG, vg)) : vg;
        oB[outIdx] = hasBound ? Math.max(mnB, Math.min(mxB, vb)) : vb;
      }
    }
  }

  const resampled: FloatRgba = { r: oR, g: oG, b: oB, a: oA, w: width, h: height, opaque };
  return fromFloatRgba(sharpen ? unsharpAntiRinging(resampled) : resampled);
}
