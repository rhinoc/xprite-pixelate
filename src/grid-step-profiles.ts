import type { PixelBuffer } from "./base.ts";

/**
 * Shared premultiplied-RGBA column/row colour-step profiles, computed once per image and reused
 * across edge-coherence screening, edge-path DP, and lattice cut snapping.
 */
const STRIDE = 4;
const CHANNELS = 4;
const ALPHA_CHANNEL = 3;
const ALPHA_SCALE = 255;
export const STEP_PROFILE_BANDS = 8;

export interface BandedStepProfiles {
  /** Per-band horizontal step sums (length = width). */
  bandsX: readonly Float64Array[];
  /** Per-band vertical step sums (length = height). */
  bandsY: readonly Float64Array[];
  /** Whole-image horizontal step sums (length = width). */
  x: Float64Array;
  /** Whole-image vertical step sums (length = height). */
  y: Float64Array;
}

const cache = new WeakMap<PixelBuffer, BandedStepProfiles>();

export function imageStepProfiles(image: PixelBuffer): BandedStepProfiles {
  const cached = cache.get(image);
  if (cached) return cached;
  const { width, height, data } = image;
  const bandsX = Array.from({ length: STEP_PROFILE_BANDS }, () => new Float64Array(width));
  const bandsY = Array.from({ length: STEP_PROFILE_BANDS }, () => new Float64Array(height));
  const columnBand = Int32Array.from({ length: width }, (_, column) =>
    Math.floor((column * STEP_PROFILE_BANDS) / width),
  );
  const invAlpha = 1 / ALPHA_SCALE;
  let above = new Float64Array(width * CHANNELS);
  let current = new Float64Array(width * CHANNELS);
  for (let row = 0; row < height; row++) {
    const across = bandsX[Math.floor((row * STEP_PROFILE_BANDS) / height)];
    for (
      let column = 0, o = row * width * STRIDE, at = 0;
      column < width;
      column++, o += STRIDE, at += CHANNELS
    ) {
      const a = data[o + ALPHA_CHANNEL];
      if (a === 255) {
        current[at] = data[o];
        current[at + 1] = data[o + 1];
        current[at + 2] = data[o + 2];
        current[at + 3] = 255;
      } else if (a === 0) {
        current[at] = 0;
        current[at + 1] = 0;
        current[at + 2] = 0;
        current[at + 3] = 0;
      } else {
        const alpha = a * invAlpha;
        current[at] = data[o] * alpha;
        current[at + 1] = data[o + 1] * alpha;
        current[at + 2] = data[o + 2] * alpha;
        current[at + 3] = a;
      }
    }
    if (row > 0) {
      for (let column = 0, at = 0; column < width; column++, at += CHANNELS) {
        if (column > 0) {
          across[column] +=
            Math.abs(current[at] - current[at - 4]) +
            Math.abs(current[at + 1] - current[at - 3]) +
            Math.abs(current[at + 2] - current[at - 2]) +
            Math.abs(current[at + 3] - current[at - 1]);
        }
        bandsY[columnBand[column]][row] +=
          Math.abs(current[at] - above[at]) +
          Math.abs(current[at + 1] - above[at + 1]) +
          Math.abs(current[at + 2] - above[at + 2]) +
          Math.abs(current[at + 3] - above[at + 3]);
      }
    } else {
      for (let column = 1, at = CHANNELS; column < width; column++, at += CHANNELS) {
        across[column] +=
          Math.abs(current[at] - current[at - 4]) +
          Math.abs(current[at + 1] - current[at - 3]) +
          Math.abs(current[at + 2] - current[at - 2]) +
          Math.abs(current[at + 3] - current[at - 1]);
      }
    }
    const tmp = above;
    above = current;
    current = tmp;
  }
  const x = new Float64Array(width);
  const y = new Float64Array(height);
  for (let b = 0; b < STEP_PROFILE_BANDS; b++) {
    const bx = bandsX[b];
    const by = bandsY[b];
    for (let i = 0; i < width; i++) x[i] += bx[i];
    for (let i = 0; i < height; i++) y[i] += by[i];
  }
  const result: BandedStepProfiles = { bandsX, bandsY, x, y };
  cache.set(image, result);
  return result;
}
