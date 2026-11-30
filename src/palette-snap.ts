import type { PixelBuffer, Rgba } from "./base.ts";
import { oklabToRgb, rgbToOklab, type Oklab } from "./quantization.ts";
import { PixelationDither, type PaletteSnapOptions } from "./types.ts";

/**
 * Optional "snap palette" step for a recovered (small) image: collapse the many near-shades that
 * AI art and JPEG sources leave behind into a clean, flat palette, or snap to a palette the user
 * supplies. Rare-but-important colours (skin tones, highlights) are kept by two rules:
 *  - only near-duplicates (within the OKLab distance threshold) are ever merged without a budget, and
 *  - k-means is seeded by weighted farthest-point selection, so a colour far from everything else
 *    gets its own palette entry before a frequent shade that is only a little different.
 * Alpha is never clustered: each pixel keeps its own opacity and fully transparent pixels stay put.
 * When Limit colors dithering is on, the built palette is applied per pixel with ordered
 * (Bayer 8×8 → palette, ported from tensorhead/dithering MIT) or Floyd–Steinberg error
 * diffusion instead of a flat shade remap.
 */
const MIN_COLORS = 2;
const MAX_COLORS = 256;
const DEFAULT_COLORS = 16;
/** OKLab Euclidean distance below which two colours are treated as near-duplicates. */
const NEAR_DUPLICATE_OKLAB_DISTANCE = 0.03;
/** Seeding score = distance * count^SEED_WEIGHT: mostly distance, a little frequency. */
const SEED_WEIGHT = 0.25;
/** Cluster pull = count^PULL_WEIGHT, so large flat areas do not drag centroids off rare colours. */
const PULL_WEIGHT = 0.5;
const SALIENCY_SIGMA = 2.5;
const SALIENCY_BOOST = 3.5;
const SALIENCY_CHROMA_WEIGHT = 2.4;
const MAX_ITERATIONS = 32;
const CHANNELS = 4;
/**
 * Bayer 8×8 indices from tensorhead/dithering (MIT). Thresholds use (index + 0.5) / 64.
 * See https://github.com/tensorhead/dithering — matrices.rs / ordered.rs ordered_palette.
 */
const BAYER_8 = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28,
  52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7,
  39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
];

interface Shade {
  rgb: [number, number, number];
  oklab: Oklab;
  count: number;
  salienceSum: number;
}

const distance = (a: Oklab, b: Oklab, chromaWeight = 1) =>
  Math.sqrt((a[0] - b[0]) ** 2 + chromaWeight * ((a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2));

const clampByte = (value: number) => Math.max(0, Math.min(255, Math.round(value)));

function blurPlane(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(sigma * 2.5));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    k[i + r] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        acc += src[row + Math.max(0, Math.min(w - 1, x + i))] * k[i + r];
      }
      tmp[row + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        acc += tmp[Math.max(0, Math.min(h - 1, y + i)) * w + x] * k[i + r];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

/** Local OKLab brightness + chroma distinctiveness so rare focal accents win palette slots. */
function computePixelSalience(
  image: PixelBuffer,
  shades: readonly Shade[],
  index: Int32Array,
): Float32Array {
  const { width: w, height: h } = image;
  const n = w * h;
  const L = new Float32Array(n);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  let meanL = 0;
  let meanA = 0;
  let meanB = 0;
  let vis = 0;
  for (let i = 0; i < n; i++) {
    const si = index[i];
    if (si < 0) continue;
    const ok = shades[si].oklab;
    L[i] = ok[0];
    A[i] = ok[1];
    B[i] = ok[2];
    meanL += ok[0];
    meanA += ok[1];
    meanB += ok[2];
    vis += 1;
  }
  if (vis > 0 && vis < n) {
    meanL /= vis;
    meanA /= vis;
    meanB /= vis;
    for (let i = 0; i < n; i++) {
      if (index[i] < 0) {
        L[i] = meanL;
        A[i] = meanA;
        B[i] = meanB;
      }
    }
  }
  const L2 = blurPlane(L, w, h, SALIENCY_SIGMA);
  const A2 = blurPlane(A, w, h, SALIENCY_SIGMA);
  const B2 = blurPlane(B, w, h, SALIENCY_SIGMA);
  const sal = new Float32Array(n);
  let maxS = 1e-6;
  for (let i = 0; i < n; i++) {
    if (index[i] < 0) continue;
    const s =
      Math.abs(L[i] - L2[i]) * 1.4 +
      Math.hypot(A[i] - A2[i], B[i] - B2[i]) * 4.5 +
      Math.hypot(A[i], B[i]) * 1.2;
    sal[i] = s;
    if (s > maxS) maxS = s;
  }
  const invMax = 1 / maxS;
  for (let i = 0; i < n; i++) {
    if (index[i] >= 0) sal[i] = 1 + SALIENCY_BOOST * (sal[i] * invMax) ** 1.25;
  }
  return sal;
}

function histogram(image: PixelBuffer, useSaliency: boolean): { shades: Shade[]; index: Int32Array } {
  const { data } = image;
  const pixels = data.length / CHANNELS;
  const seen = new Map<number, number>();
  const shades: Shade[] = [];
  const index = new Int32Array(pixels).fill(-1);
  for (let i = 0; i < pixels; i++) {
    const o = i * CHANNELS;
    if (data[o + 3] === 0) continue;
    const key = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
    let at = seen.get(key);
    if (at === undefined) {
      at = shades.length;
      seen.set(key, at);
      shades.push({
        rgb: [data[o], data[o + 1], data[o + 2]],
        oklab: rgbToOklab(data[o], data[o + 1], data[o + 2]),
        count: 0,
        salienceSum: 0,
      });
    }
    shades[at].count += 1;
    index[i] = at;
  }
  if (useSaliency && image.width * image.height >= 16 && shades.length > 2) {
    const sal = computePixelSalience(image, shades, index);
    for (let i = 0; i < pixels; i++) {
      const si = index[i];
      if (si >= 0) shades[si].salienceSum += sal[i];
    }
  } else {
    for (const shade of shades) shade.salienceSum = shade.count;
  }
  return { shades, index };
}

/** Greedy leader clustering, heaviest first: only colours within the OKLab threshold share a group. */
function mergeNearDuplicates(shades: readonly Shade[], chromaWeight = 1): number[][] {
  const order = shades.map((_, i) => i).sort((a, b) => shades[b].count - shades[a].count || a - b);
  const groups: number[][] = [];
  const threshold2 = NEAR_DUPLICATE_OKLAB_DISTANCE ** 2;
  for (const i of order) {
    const oklab = shades[i].oklab;
    let best = -1,
      bestDistance2 = threshold2;
    for (let g = 0; g < groups.length; g++) {
      const leader = shades[groups[g][0]].oklab;
      const dx = oklab[0] - leader[0];
      const dy = oklab[1] - leader[1];
      const dz = oklab[2] - leader[2];
      const d2 = dx * dx + chromaWeight * (dy * dy + dz * dz);
      if (d2 <= bestDistance2) {
        bestDistance2 = d2;
        best = g;
        // Exact match is optimal; skip remaining groups.
        if (d2 === 0) break;
      }
    }
    if (best < 0) groups.push([i]);
    else groups[best].push(i);
  }
  return groups;
}

interface Point {
  oklab: Oklab;
  count: number;
  salience: number;
  members: number[];
}

function toPoints(shades: readonly Shade[], groups: readonly number[][]): Point[] {
  return groups.map((members) => {
    let count = 0;
    let salience = 0;
    const sum: [number, number, number] = [0, 0, 0];
    for (const m of members) {
      count += shades[m].count;
      salience += shades[m].salienceSum;
      for (let c = 0; c < 3; c++) sum[c] += shades[m].oklab[c] * shades[m].count;
    }
    const oklab: Oklab = [sum[0] / count, sum[1] / count, sum[2] / count];
    return {
      oklab,
      count,
      salience: count > 0 ? salience / count : 1,
      members,
    };
  });
}

/** Weighted farthest-point seeding: start from the commonest colour, then keep adding the colour
 * that is farthest from every seed so far (weighted by count and local visual salience). */
function seed(points: readonly Point[], k: number, chromaWeight: number): Oklab[] {
  let first = 0;
  for (let i = 1; i < points.length; i++) if (points[i].count > points[first].count) first = i;
  const seeds: Oklab[] = [points[first].oklab];
  const nearest = points.map((p) => distance(p.oklab, seeds[0], chromaWeight));
  while (seeds.length < k) {
    let pick = -1,
      pickScore = 0;
    for (let i = 0; i < points.length; i++) {
      const score = nearest[i] * points[i].count ** SEED_WEIGHT * points[i].salience ** 0.5;
      if (score > pickScore) {
        pickScore = score;
        pick = i;
      }
    }
    if (pick < 0) break;
    seeds.push(points[pick].oklab);
    for (let i = 0; i < points.length; i++)
      nearest[i] = Math.min(nearest[i], distance(points[i].oklab, points[pick].oklab, chromaWeight));
  }
  return seeds;
}

function cluster(points: readonly Point[], k: number, chromaWeight: number): number[] {
  const centers = seed(points, k, chromaWeight);
  const assign = new Int32Array(points.length).fill(-1);
  // Flatten points and centres into typed arrays so the assignment loop avoids
  // per-access bounds checks and object property lookups in the inner loop.
  const n = points.length;
  const pointData = new Float64Array(n * 3);
  const pointWeight = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    pointData[i * 3] = points[i].oklab[0];
    pointData[i * 3 + 1] = points[i].oklab[1];
    pointData[i * 3 + 2] = points[i].oklab[2];
    pointWeight[i] = points[i].count ** PULL_WEIGHT * points[i].salience;
  }
  const centerData = new Float64Array(centers.length * 3);
  const writeCenter = (c: number, value: Oklab) => {
    centerData[c * 3] = value[0];
    centerData[c * 3 + 1] = value[1];
    centerData[c * 3 + 2] = value[2];
  };
  for (let c = 0; c < centers.length; c++) writeCenter(c, centers[c]);
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const px = pointData[i * 3];
      const py = pointData[i * 3 + 1];
      const pz = pointData[i * 3 + 2];
      let best = 0,
        bestDistance = Infinity;
      for (let c = 0; c < centers.length; c++) {
        const dx = px - centerData[c * 3];
        const dy = py - centerData[c * 3 + 1];
        const dz = pz - centerData[c * 3 + 2];
        const d = dx * dx + chromaWeight * (dy * dy + dz * dz);
        if (d < bestDistance) {
          bestDistance = d;
          best = c;
        }
      }
      if (assign[i] !== best) {
        assign[i] = best;
        changed = true;
      }
    }
    if (!changed) break;
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) {
      const weight = pointWeight[i];
      const s = sums[assign[i]];
      s[0] += pointData[i * 3] * weight;
      s[1] += pointData[i * 3 + 1] * weight;
      s[2] += pointData[i * 3 + 2] * weight;
      s[3] += weight;
    }
    for (let c = 0; c < centers.length; c++)
      if (sums[c][3] > 0)
        writeCenter(c, [
          sums[c][0] / sums[c][3],
          sums[c][1] / sums[c][3],
          sums[c][2] / sums[c][3],
        ]);
  }
  return Array.from(assign);
}

function paletteOklabs(palette: readonly Rgba[]): { oklabs: Oklab[]; rgb: Rgba[] } {
  const visible = palette.filter((color) => color[3] > 0);
  if (!visible.length) throw new RangeError("Choose a palette containing a visible color.");
  return {
    oklabs: visible.map((c) => rgbToOklab(c[0], c[1], c[2])),
    rgb: visible.map((c) => c),
  };
}

function nearestPaletteRgb(
  oklab: Oklab,
  oklabs: readonly Oklab[],
  rgb: readonly Rgba[],
  chromaWeight = 1,
): [number, number, number] {
  let best = 0,
    bestDistance = Infinity;
  for (let i = 0; i < oklabs.length; i++) {
    const d = distance(oklab, oklabs[i], chromaWeight);
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  }
  return [rgb[best][0], rgb[best][1], rgb[best][2]];
}

/**
 * Per-channel palette spread used by ordered Bayer→palette (tensorhead/dithering):
 * (max − min) / (distinct − 1) in each channel; 0 when the channel is constant.
 */
function paletteSpread(palette: readonly Rgba[]): [number, number, number] {
  const spread: [number, number, number] = [0, 0, 0];
  for (let channel = 0; channel < 3; channel++) {
    const values: number[] = [];
    for (const color of palette) {
      const value = color[channel];
      if (!values.includes(value)) values.push(value);
    }
    values.sort((a, b) => a - b);
    if (values.length > 1)
      spread[channel] = (values[values.length - 1] - values[0]) / (values.length - 1);
  }
  return spread;
}

/** Nearest palette entry by Euclidean RGB distance (working space of tensorhead/dithering). */
function nearestPaletteRgbEuclidean(
  r: number,
  g: number,
  b: number,
  palette: readonly Rgba[],
): [number, number, number] {
  let best = 0,
    bestDistance = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const dr = r - palette[i][0];
    const dg = g - palette[i][1];
    const db = b - palette[i][2];
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  }
  return [palette[best][0], palette[best][1], palette[best][2]];
}

/**
 * Ordered Bayer 8×8 → palette. Port of tensorhead/dithering `ordered_palette` (MIT):
 * threshold offset (t − 0.5) scaled by each channel's palette spread, then RGB nearest.
 * Unlike ±RGB Bayer then OKLab nearest, this still dithers when every pixel is already a palette colour.
 */
function orderedBayer8ToPalette(image: PixelBuffer, palette: readonly Rgba[]): PixelBuffer {
  const spread = paletteSpread(palette);
  const output = new Uint8ClampedArray(image.data);
  const { width, height, data } = image;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * CHANNELS;
      if (data[at + 3] === 0) continue;
      const t = (BAYER_8[(y & 7) * 8 + (x & 7)] + 0.5) / 64 - 0.5;
      const chosen = nearestPaletteRgbEuclidean(
        data[at] + t * spread[0],
        data[at + 1] + t * spread[1],
        data[at + 2] + t * spread[2],
        palette,
      );
      output[at] = chosen[0];
      output[at + 1] = chosen[1];
      output[at + 2] = chosen[2];
    }
  }
  return { width, height, data: output };
}

/**
 * Floyd–Steinberg error diffusion to `palette` in OKLab-nearest space.
 * Transparent pixels are left alone.
 */
function floydSteinbergToPalette(image: PixelBuffer, palette: readonly Rgba[]): PixelBuffer {
  const { oklabs, rgb } = paletteOklabs(palette);
  const output = new Uint8ClampedArray(image.data);
  const { width, height, data } = image;
  const error = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const at = i * CHANNELS;
      if (data[at + 3] === 0) continue;
      const sample: [number, number, number] = [
        clampByte(data[at] + error[i * 3]),
        clampByte(data[at + 1] + error[i * 3 + 1]),
        clampByte(data[at + 2] + error[i * 3 + 2]),
      ];
      const chosen = nearestPaletteRgb(rgbToOklab(sample[0], sample[1], sample[2]), oklabs, rgb);
      output[at] = chosen[0];
      output[at + 1] = chosen[1];
      output[at + 2] = chosen[2];
      for (let channel = 0; channel < 3; channel++) {
        const delta = sample[channel] - chosen[channel];
        if (x + 1 < width) error[(i + 1) * 3 + channel] += (delta * 7) / 16;
        if (y + 1 < height) {
          if (x > 0) error[(i + width - 1) * 3 + channel] += (delta * 3) / 16;
          error[(i + width) * 3 + channel] += (delta * 5) / 16;
          if (x + 1 < width) error[(i + width + 1) * 3 + channel] += delta / 16;
        }
      }
    }
  }
  return { width, height, data: output };
}

function ditherToPalette(
  image: PixelBuffer,
  palette: readonly Rgba[],
  dither: PixelationDither.Ordered | PixelationDither.FloydSteinberg,
): PixelBuffer {
  return dither === PixelationDither.Ordered
    ? orderedBayer8ToPalette(image, palette)
    : floydSteinbergToPalette(image, palette);
}

interface ClusteredShades {
  palette: Rgba[];
  shadeTargets: [number, number, number][];
}

/** Cluster shades into a reduced OKLab palette (shared by flat remap and dither paths). */
function clusterShades(
  shades: readonly Shade[],
  options: PaletteSnapOptions,
  chromaWeight: number,
): ClusteredShades | null {
  const mergeChromaWeight = options.adaptive ? 1 : chromaWeight;
  const groups = mergeNearDuplicates(shades, mergeChromaWeight);
  const colors = options.adaptive
    ? Math.min(groups.length, MAX_COLORS)
    : Math.max(MIN_COLORS, Math.min(MAX_COLORS, Math.round(options.colors ?? DEFAULT_COLORS)));
  if (shades.length <= colors) return null;
  const points = toPoints(shades, groups);
  const assignment =
    points.length <= colors ? points.map((_, i) => i) : cluster(points, colors, chromaWeight);
  const sums = new Map<number, { oklab: [number, number, number]; weight: number }>();
  points.forEach((point, i) => {
    const entry = sums.get(assignment[i]) ?? { oklab: [0, 0, 0], weight: 0 };
    const wt = point.count * point.salience;
    for (let c = 0; c < 3; c++) entry.oklab[c] += point.oklab[c] * wt;
    entry.weight += wt;
    sums.set(assignment[i], entry);
  });
  const palette: Rgba[] = [];
  const paletteLabs: Oklab[] = [];
  for (const { oklab, weight } of sums.values()) {
    const centerLab: Oklab = [oklab[0] / weight, oklab[1] / weight, oklab[2] / weight];
    const rgb = oklabToRgb(centerLab[0], centerLab[1], centerLab[2]);
    palette.push([rgb[0], rgb[1], rgb[2], 255]);
    paletteLabs.push(rgbToOklab(rgb[0], rgb[1], rgb[2]));
  }
  // Reassign every shade directly to its closest final palette colour in chroma-weighted OKLab
  // instead of locking shades to their greedy pre-merge leader group.
  const shadeTargets = shades.map((shade) =>
    nearestPaletteRgb(shade.oklab, paletteLabs, palette, chromaWeight),
  );
  return { palette, shadeTargets };
}

/** Flat nearest-shade remap (no positional dither). */
function remapShades(
  image: PixelBuffer,
  shades: readonly Shade[],
  index: Int32Array,
  options: PaletteSnapOptions,
  chromaWeight: number,
): PixelBuffer {
  const output = new Uint8ClampedArray(image.data);
  let target: [number, number, number][];
  if (options.palette) {
    const { oklabs, rgb } = paletteOklabs(options.palette);
    target = shades.map((shade) => nearestPaletteRgb(shade.oklab, oklabs, rgb));
  } else {
    const clustered = clusterShades(shades, options, chromaWeight);
    if (!clustered) return { width: image.width, height: image.height, data: output };
    target = clustered.shadeTargets;
  }
  for (let i = 0; i < index.length; i++) {
    if (index[i] < 0) continue;
    const color = target[index[i]];
    output[i * CHANNELS] = color[0];
    output[i * CHANNELS + 1] = color[1];
    output[i * CHANNELS + 2] = color[2];
  }
  return { width: image.width, height: image.height, data: output };
}

/** The recovered image with its colours snapped; the source is never modified. */
export function snapPalette(image: PixelBuffer, options: PaletteSnapOptions): PixelBuffer {
  const dither = Object.values(PixelationDither).includes(options.dither as PixelationDither)
    ? (options.dither as PixelationDither)
    : PixelationDither.None;
  const useSaliency = options.saliency !== false && !options.palette;
  const chromaWeight = useSaliency ? SALIENCY_CHROMA_WEIGHT : 1;
  const { shades, index } = histogram(image, useSaliency);
  if (dither === PixelationDither.None) {
    return remapShades(image, shades, index, options, chromaWeight);
  }
  // Ordered / Floyd–Steinberg need a concrete palette, then per-pixel nearest.
  const palette = options.palette
    ? paletteOklabs(options.palette).rgb
    : (clusterShades(shades, options, chromaWeight)?.palette ?? null);
  if (!palette) {
    // Already within budget and no user palette: dither among the image's own shades.
    if (!shades.length)
      return { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
    const own: Rgba[] = shades.map((shade) => [shade.rgb[0], shade.rgb[1], shade.rgb[2], 255]);
    return ditherToPalette(image, own, dither);
  }
  return ditherToPalette(image, palette, dither);
}
