import { clampByte, UINT8_MAX, type PixelBuffer } from "./base.ts";
import { rgbFloatToOklab } from "./quantization.ts";

const CHANNELS = 4;

export interface FloatRgba {
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  a: Float32Array;
  w: number;
  h: number;
  opaque: boolean;
}

export function toFloatRgba(image: PixelBuffer): FloatRgba {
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

export function fromFloatRgba(img: FloatRgba): PixelBuffer {
  const n = img.w * img.h;
  const data = new Uint8ClampedArray(n * CHANNELS);
  for (let i = 0, p = 0; i < n; i++, p += CHANNELS) {
    const alpha = clampByte(img.a[i] * UINT8_MAX);
    if (alpha === 0) continue;
    data[p] = clampByte(img.r[i] * UINT8_MAX);
    data[p + 1] = clampByte(img.g[i] * UINT8_MAX);
    data[p + 2] = clampByte(img.b[i] * UINT8_MAX);
    data[p + 3] = alpha;
  }
  return { width: img.w, height: img.h, data };
}

export function toOklabPlanes(img: FloatRgba, alphaCutoff = 1e-4) {
  const { r, g, b, a, w, h, opaque } = img;
  const n = w * h;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!opaque && a[i] <= alphaCutoff) continue;
    const [l, ca, cb] = rgbFloatToOklab(r[i], g[i], b[i]);
    L[i] = l;
    A[i] = ca;
    B[i] = cb;
  }
  return { L, A, B };
}

export function resizeAreaFloat(img: FloatRgba, tw: number, th: number): FloatRgba {
  if (img.w === tw && img.h === th) return img;
  const { r, g, b, a, w, h, opaque } = img;
  const n = tw * th;
  const oR = new Float32Array(n);
  const oG = new Float32Array(n);
  const oB = new Float32Array(n);
  const oA = new Float32Array(n);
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

export function gaussianBlur(
  src: Float32Array,
  w: number,
  h: number,
  sigma: number,
  radiusMult = 3,
): Float32Array {
  const rad = Math.max(1, Math.ceil(sigma * radiusMult));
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

/** Sobel gradient structure tensor (E, F, G) smoothed by `sigma`, over one or more channels. */
export function sobelTensor(channels: readonly Float32Array[], w: number, h: number, sigma: number) {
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
      for (const ch of channels) {
        const gx =
          (ch[ym * w + xp] +
            2 * ch[y * w + xp] +
            ch[yp * w + xp] -
            ch[ym * w + xm] -
            2 * ch[y * w + xm] -
            ch[yp * w + xm]) *
          0.25;
        const gy =
          (ch[yp * w + xm] +
            2 * ch[yp * w + x] +
            ch[yp * w + xp] -
            ch[ym * w + xm] -
            2 * ch[ym * w + x] -
            ch[ym * w + xp]) *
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
  return {
    E: gaussianBlur(E, w, h, sigma),
    F: gaussianBlur(F, w, h, sigma),
    G: gaussianBlur(G, w, h, sigma),
  };
}
