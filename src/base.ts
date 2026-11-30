/** Pixel data and checks shared by the importer. Kept free of editor types. */

export type Rgba = readonly [number, number, number, number];

/** Straight-alpha RGBA pixels, row by row. */
export interface PixelBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export const UINT8_MAX = 255;
/** Keep accidental allocations bounded while allowing ordinary 4K imports. */
export const MAX_IMAGE_DIMENSION = 32_768;
export const MAX_IMAGE_PIXELS = 64_000_000;
const CHANNELS = 4;

/** Constrains a number to an inclusive interval. */
export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

export function clampByte(value: number): number {
  return clamp(Math.round(value), 0, UINT8_MAX);
}

export function assertDimension(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_IMAGE_DIMENSION) {
    throw new RangeError(`${label} must be an integer from 1 to ${MAX_IMAGE_DIMENSION}`);
  }
  return value;
}

export function assertPixelCount(width: number, height: number, label = "image"): void {
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new RangeError(`${label} is too large; at most ${MAX_IMAGE_PIXELS} pixels are supported`);
  }
}

export function assertPixelBuffer(image: PixelBuffer, label = "image"): void {
  if (!image || typeof image !== "object") {
    throw new TypeError(`${label} must be a PixelBuffer`);
  }
  assertDimension(image.width, `${label}.width`);
  assertDimension(image.height, `${label}.height`);
  const pixels = image.width * image.height;
  if (!Number.isSafeInteger(pixels) || pixels > MAX_IMAGE_PIXELS) {
    throw new RangeError(`${label} is too large; at most ${MAX_IMAGE_PIXELS} pixels are supported`);
  }
  if (!(image.data instanceof Uint8ClampedArray)) {
    throw new TypeError(`${label}.data must be a Uint8ClampedArray`);
  }
  const expectedLength = pixels * CHANNELS;
  if (image.data.length !== expectedLength) {
    throw new RangeError(`${label}.data must contain exactly ${expectedLength} bytes`);
  }
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const MIX_PRIME = 0x9e3779b1;
const DEFAULT_MEMO_SIZE = 4;
const MAX_REMEMBERED_PIXELS = 2_097_152;

/** Two independent 32-bit hashes (FNV-1a + multiplicative mix) over RGBA pixels. */
export function fingerprintBuffer(data: Uint8ClampedArray): string {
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

/** Small per-callsite LRU cache returning defensive pixel copies. */
export function createBufferMemo(limit = DEFAULT_MEMO_SIZE) {
  const entries: { key: string; result: PixelBuffer }[] = [];
  return (image: PixelBuffer, variant: string, compute: () => PixelBuffer): PixelBuffer => {
    const key = `${image.width}x${image.height}:${fingerprintBuffer(image.data)}:${variant}`;
    const hit = entries.find((entry) => entry.key === key);
    if (hit) return { ...hit.result, data: hit.result.data.slice() };
    const result = compute();
    if (result.width * result.height <= MAX_REMEMBERED_PIXELS) {
      entries.unshift({ key, result: { ...result, data: result.data.slice() } });
      entries.length = Math.min(entries.length, limit);
    }
    return result;
  };
}
