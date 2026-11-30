import { assertPixelBuffer, UINT8_MAX, type PixelBuffer } from "./base.ts";
import { rgbToOklab, type Oklab } from "./quantization.ts";

const CHANNELS = 4;
const ALPHA = 3;

export interface RemoveOrphanPixelsOptions {
  /** Replace isolated interior colors. Disable this for dithered art. Defaults to true. */
  absorbInterior?: boolean;
}

function rgbAt(data: Uint8ClampedArray, offset: number): number {
  return (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
}

function majorityNeighborColor(
  data: Uint8ClampedArray,
  offset: number,
  neighbors: readonly number[],
  colors: Uint32Array,
): number | undefined {
  const center = rgbAt(data, offset);
  let candidate = 0;
  let votes = 0;
  for (let i = 0; i < neighbors.length; i++) {
    const neighbor = offset + neighbors[i];
    if (data[neighbor + ALPHA] !== UINT8_MAX) return;
    const color = rgbAt(data, neighbor);
    if (color === center) return;
    colors[i] = color;
    // Cancel opposing votes, then verify the candidate has a strict majority.
    if (votes === 0) candidate = color;
    votes += color === candidate ? 1 : -1;
  }
  if (votes === 0) return;
  let count = 0;
  for (const color of colors) if (color === candidate) count++;
  if (count > neighbors.length / 2) return candidate;
}

/**
 * Clear fully opaque pixels separated from visible art on all four sides. In an opaque interior,
 * replace a color unsupported by all eight neighbors only if those neighbors have a strict
 * majority color. Decisions use the original pixels and never change the input buffer.
 */
export function removeOrphanPixels(
  image: PixelBuffer,
  { absorbInterior = true }: RemoveOrphanPixelsOptions = {},
): PixelBuffer {
  assertPixelBuffer(image);
  const { width, height, data } = image;
  if (width === 1 && height === 1) return image;
  const stride = width * CHANNELS;
  const neighbors = [
    -CHANNELS, CHANNELS, -stride, stride,
    -stride - CHANNELS, -stride + CHANNELS, stride - CHANNELS, stride + CHANNELS,
  ];
  const colors = new Uint32Array(neighbors.length);
  let output: Uint8ClampedArray | undefined;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const offset = y * stride + x * CHANNELS;
      const alpha = offset + ALPHA;
      if (data[alpha] !== UINT8_MAX) continue;
      if (
        (x === 0 || data[alpha - CHANNELS] === 0) &&
        (x === width - 1 || data[alpha + CHANNELS] === 0) &&
        (y === 0 || data[alpha - stride] === 0) &&
        (y === height - 1 || data[alpha + stride] === 0)
      ) {
        (output ??= data.slice()).fill(0, offset, offset + CHANNELS);
        continue;
      }
      if (!absorbInterior || x === 0 || y === 0 || x === width - 1 || y === height - 1) continue;
      const replacement = majorityNeighborColor(data, offset, neighbors, colors);
      if (replacement === undefined) continue;
      output ??= data.slice();
      output[offset] = replacement >> 16;
      output[offset + 1] = (replacement >> 8) & 255;
      output[offset + 2] = replacement & 255;
    }
  return output ? { ...image, data: output } : image;
}

const DEFAULT_SPECKLE_DELTA_E = 0.22;
const ISOLATED_NEAREST_DELTA_E = 0.14;

/**
 * Contrast-aware stray speckle cleanup: absorbs isolated 1-pixel interior speckles whose OKLab
 * distance to the surrounding majority cluster is below `maxDeltaE`, while keeping high-contrast
 * focal landmarks (eye pupils, 1 px white sclera, pearl/lantern highlights) and diagonal 1 px
 * strokes intact.
 */
export function cleanStraySpeckles(
  image: PixelBuffer,
  maxDeltaE = DEFAULT_SPECKLE_DELTA_E,
): PixelBuffer {
  assertPixelBuffer(image);
  const { width: w, height: h, data } = image;
  if (w < 3 || h < 3) return image;
  const stride = w * CHANNELS;
  const labCache = new Map<number, Oklab>();
  const labOf = (key: number): Oklab => {
    let v = labCache.get(key);
    if (!v) {
      v = rgbToOklab((key >> 16) & 255, (key >> 8) & 255, key & 255);
      labCache.set(key, v);
    }
    return v;
  };
  const dE = (k1: number, k2: number) => {
    const a = labOf(k1);
    const b = labOf(k2);
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  };

  let output: Uint8ClampedArray | undefined;
  const n4 = new Int32Array(4);
  const n8 = new Int32Array(8);

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const o = y * stride + x * CHANNELS;
      if (data[o + ALPHA] !== UINT8_MAX) continue;
      // Only clean interior pixels whose 4 cardinal neighbors are also opaque.
      const oL = o - CHANNELS;
      const oR = o + CHANNELS;
      const oU = o - stride;
      const oD = o + stride;
      if (
        data[oL + ALPHA] !== UINT8_MAX ||
        data[oR + ALPHA] !== UINT8_MAX ||
        data[oU + ALPHA] !== UINT8_MAX ||
        data[oD + ALPHA] !== UINT8_MAX
      ) {
        continue;
      }
      const k = rgbAt(data, o);
      n4[0] = rgbAt(data, oL);
      n4[1] = rgbAt(data, oR);
      n4[2] = rgbAt(data, oU);
      n4[3] = rgbAt(data, oD);
      if (n4[0] === k || n4[1] === k || n4[2] === k || n4[3] === k) continue;

      const oUL = oU - CHANNELS;
      const oUR = oU + CHANNELS;
      const oDL = oD - CHANNELS;
      const oDR = oD + CHANNELS;
      const d0 = data[oUL + ALPHA] === UINT8_MAX ? rgbAt(data, oUL) : -1;
      const d1 = data[oUR + ALPHA] === UINT8_MAX ? rgbAt(data, oUR) : -1;
      const d2 = data[oDL + ALPHA] === UINT8_MAX ? rgbAt(data, oDL) : -1;
      const d3 = data[oDR + ALPHA] === UINT8_MAX ? rgbAt(data, oDR) : -1;
      const diagSame =
        (d0 === k ? 1 : 0) + (d1 === k ? 1 : 0) + (d2 === k ? 1 : 0) + (d3 === k ? 1 : 0);
      if (diagSame >= 2) continue;

      // Majority vote across 4-neighbors
      let best4 = n4[0];
      let best4C = 0;
      for (let i = 0; i < 4; i++) {
        let cnt = 1;
        for (let j = i + 1; j < 4; j++) if (n4[j] === n4[i]) cnt++;
        if (cnt > best4C) {
          best4C = cnt;
          best4 = n4[i];
        }
      }

      let replace = -1;
      if (best4C >= 3 && dE(k, best4) < maxDeltaE) {
        replace = best4;
      } else if (diagSame === 0) {
        n8[0] = n4[0];
        n8[1] = n4[1];
        n8[2] = n4[2];
        n8[3] = n4[3];
        n8[4] = d0;
        n8[5] = d1;
        n8[6] = d2;
        n8[7] = d3;
        let best8 = n8[0];
        let best8C = 0;
        for (let i = 0; i < 8; i++) {
          if (n8[i] < 0) continue;
          let cnt = 1;
          for (let j = i + 1; j < 8; j++) if (n8[j] === n8[i]) cnt++;
          if (cnt > best8C) {
            best8C = cnt;
            best8 = n8[i];
          }
        }
        if (best8C >= 5 && dE(k, best8) < maxDeltaE) {
          replace = best8;
        } else {
          let nearest = n4[0];
          let minD = Infinity;
          for (let i = 0; i < 4; i++) {
            const dist = dE(k, n4[i]);
            if (dist < minD) {
              minD = dist;
              nearest = n4[i];
            }
          }
          if (minD < ISOLATED_NEAREST_DELTA_E) replace = nearest;
        }
      }

      if (replace >= 0) {
        output ??= data.slice();
        output[o] = (replace >> 16) & 255;
        output[o + 1] = (replace >> 8) & 255;
        output[o + 2] = replace & 255;
      }
    }
  }
  return output ? { ...image, data: output } : image;
}
