import {
  RESIDUAL_FLOOR,
  describedLines,
} from "./grid-description-length.ts";
import { shiftedGridImage, type GridImageView } from "./grid-sampling.ts";
import { PixelGridSamplingAxis } from "./types.ts";

/**
 * Strip shifts of a grid. Every strip of cells (a row of cells for the column cuts, a column of
 * cells for the row cuts) may move the cuts across it by whole pixels, within half a cell, as a
 * warped, sheared or row-jittered upscale displaces them. Each strip takes the shift that leaves
 * the least variance inside its cells, and moving every strip back by its shift straightens the
 * grid. The column cuts are settled first, the row cuts then on the straightened columns. The
 * variance is read on the lines a description covers, so a large image costs no more than its
 * description.
 *
 * The same search with every strip confined to the anti-phase of its shift (a quarter to three
 * quarters of a cell away) straightens the twin. Because every strip picks its shift from the
 * image, the search finds some phase evidence on any content; `chanceEvidence` measures how much
 * at pitches the grid does not have.
 */
const STRIDE = 4;
const CHANNELS = 3;
const ALPHA_SCALE = 255;
/** The anti-phase window of a shift, in cells. */
const ANTI_PHASE_FROM = 0.25;
const ANTI_PHASE_TO = 0.75;
const HALF = 0.5;
/**
 * Pitch factors at which the chance evidence is measured: a quarter octave either side, clear of
 * the grid's octaves and of its neighbouring cell counts.
 */
export const OFF_PITCH_FACTORS = [2 ** 0.25, 2 ** -0.25] as const;
/** Cells and pixels per cell an off-pitch lattice needs to be searched. */
const MIN_OFF_PITCH_CELLS = 3;
const MIN_OFF_PITCH = 1.5;
const TIE = 1e-9;

/** Per described line, prefix sums along it of the premultiplied colour and of its squared norm. */
export interface LinePrefix {
  length: number;
  /** The described lines, ascending. */
  lines: Int32Array;
  sums: Float64Array;
}

export function linePrefix(image: GridImageView, vertical: boolean): LinePrefix {
  const { width, height, data, offset, rowOffsets, colOffsets } = image;
  const length = vertical ? height : width;
  const lines = describedLines(vertical ? width : height, length);
  const stride4 = CHANNELS + 1;
  const rowStride = (length + 1) * stride4;
  const sums = new Float64Array(lines.length * rowStride);
  const invAlpha = 1 / ALPHA_SCALE;
  const offsets =
    (vertical ? colOffsets : rowOffsets) ? new Int32Array(length) : null;
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k],
      base = k * rowStride;
    let sr = 0,
      sg = 0,
      sb = 0,
      sq = 0;
    if (offsets) {
      if (vertical) colOffsets!(line, offsets);
      else rowOffsets!(line, offsets);
      for (let p = 0; p < length; p++) {
        const o = offsets[p];
        const a = data[o + CHANNELS];
        if (a === 255) {
          const red = data[o],
            green = data[o + 1],
            blue = data[o + 2];
          sr += red;
          sg += green;
          sb += blue;
          sq += red * red + green * green + blue * blue;
        } else if (a !== 0) {
          const alpha = a * invAlpha;
          const red = data[o] * alpha,
            green = data[o + 1] * alpha,
            blue = data[o + 2] * alpha;
          sr += red;
          sg += green;
          sb += blue;
          sq += red * red + green * green + blue * blue;
        }
        const at = base + (p + 1) * stride4;
        sums[at] = sr;
        sums[at + 1] = sg;
        sums[at + 2] = sb;
        sums[at + 3] = sq;
      }
    } else if (!offset) {
      const pStride = vertical ? width * STRIDE : STRIDE;
      let o = (vertical ? line : line * width) * STRIDE;
      for (let p = 0; p < length; p++, o += pStride) {
        const a = data[o + CHANNELS];
        if (a === 255) {
          const red = data[o],
            green = data[o + 1],
            blue = data[o + 2];
          sr += red;
          sg += green;
          sb += blue;
          sq += red * red + green * green + blue * blue;
        } else if (a !== 0) {
          const alpha = a * invAlpha;
          const red = data[o] * alpha,
            green = data[o + 1] * alpha,
            blue = data[o + 2] * alpha;
          sr += red;
          sg += green;
          sb += blue;
          sq += red * red + green * green + blue * blue;
        }
        const at = base + (p + 1) * stride4;
        sums[at] = sr;
        sums[at + 1] = sg;
        sums[at + 2] = sb;
        sums[at + 3] = sq;
      }
    } else {
      for (let p = 0; p < length; p++) {
        const o = vertical ? offset(line, p) : offset(p, line);
        const a = data[o + CHANNELS];
        if (a === 255) {
          const red = data[o],
            green = data[o + 1],
            blue = data[o + 2];
          sr += red;
          sg += green;
          sb += blue;
          sq += red * red + green * green + blue * blue;
        } else if (a !== 0) {
          const alpha = a * invAlpha;
          const red = data[o] * alpha,
            green = data[o + 1] * alpha,
            blue = data[o + 2] * alpha;
          sr += red;
          sg += green;
          sb += blue;
          sq += red * red + green * green + blue * blue;
        }
        const at = base + (p + 1) * stride4;
        sums[at] = sr;
        sums[at + 1] = sg;
        sums[at + 2] = sb;
        sums[at + 3] = sq;
      }
    }
  }
  return { length, lines, sums };
}

/** The image's line prefixes along each axis, computed once for every grid read on it. */
export class StripImage {
  private readonly prefixes: (LinePrefix | null)[] = [null, null];

  constructor(readonly image: GridImageView) {}

  prefix(vertical: boolean): LinePrefix {
    const axis = Number(vertical);
    return (this.prefixes[axis] ??= linePrefix(this.image, vertical));
  }
}

/** Squared deviation from their mean of the pixels [from, to) of one line. */
export function intervalEnergy(sums: Float64Array, base: number, from: number, to: number) {
  if (to <= from) return 0;
  const count = to - from,
    start = base + from * (CHANNELS + 1),
    end = base + to * (CHANNELS + 1);
  let energy = sums[end + CHANNELS] - sums[start + CHANNELS];
  const red = sums[end] - sums[start],
    green = sums[end + 1] - sums[start + 1],
    blue = sums[end + 2] - sums[start + 2];
  if (energy === 0 && red === 0 && green === 0 && blue === 0) return energy;
  energy -= (red * red) / count;
  energy -= (green * green) / count;
  energy -= (blue * blue) / count;
  return energy;
}

interface StripShifts {
  shifts: number[];
  /** Variance left inside the cells, summed over every pixel and channel. */
  energy: number;
  /** Shifts a strip chooses among. */
  options: number;
}

const pitchOf = (cuts: readonly number[]) => (cuts[cuts.length - 1] - cuts[0]) / (cuts.length - 1);

/** Index of the first described line at or after `line`. */
function lineIndex(lines: Int32Array, line: number): number {
  let low = 0,
    high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lines[middle] < line) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * For each strip of lines between consecutive `across` cuts, the shift of the inner `cuts` that
 * leaves the least energy inside the cells. With `anchor`, each strip's shift is confined to the
 * anti-phase window of the anchor's.
 */
function stripShifts(
  prefix: LinePrefix,
  cuts: readonly number[],
  across: readonly number[],
  anchor?: readonly number[],
): StripShifts {
  const { length, lines, sums } = prefix;
  const cells = cuts.length - 1;
  const pitch = pitchOf(cuts);
  const low = -Math.floor((pitch - 1) * HALF),
    high = Math.floor(pitch * HALF);
  const shifts: number[] = [];
  const lineStride = (length + 1) * (CHANNELS + 1);
  let allInteger = true;
  for (let i = 0; i <= cells; i++) {
    if (!Number.isInteger(cuts[i])) {
      allInteger = false;
      break;
    }
  }
  const intPos = allInteger ? new Int32Array(cells + 1) : null;
  const pos4 = allInteger ? new Int32Array(cells + 1) : null;
  const invCounts = allInteger ? new Float64Array(cells) : null;
  const positions = allInteger ? null : new Float64Array(cells + 1);
  let energy = 0;
  for (let k = 0; k + 1 < across.length; k++) {
    const from = anchor ? Math.ceil(anchor[k] + ANTI_PHASE_FROM * pitch) : low,
      to = anchor ? Math.floor(anchor[k] + ANTI_PHASE_TO * pitch) : high;
    const first = lineIndex(lines, across[k]),
      last = lineIndex(lines, across[k + 1]);
    let stripTotalSq = 0;
    if (allInteger) {
      for (let line = first; line < last; line++)
        stripTotalSq += sums[line * lineStride + length * 4 + 3];
    }
    let best = from,
      least = Infinity;
    for (let shift = from; shift <= to; shift++) {
      let sum = 0;
      if (allInteger) {
        let prev = 0;
        intPos![0] = 0;
        pos4![0] = 0;
        for (let i = 1; i <= cells; i++) {
          let at = i === cells ? length : cuts[i] + shift;
          if (at < 0) at = 0;
          else if (at > length) at = length;
          if (at < prev) at = prev;
          intPos![i] = at;
          pos4![i] = at << 2;
          const count = at - prev;
          invCounts![i - 1] = count > 0 ? 1 / count : 0;
          prev = at;
        }
        let explained = 0;
        for (let line = first; line < last; line++) {
          const base = line * lineStride;
          if (sums[base + (length << 2) + 3] === 0) continue;
          for (let i = 0; i < cells; i++) {
            const inv = invCounts![i];
            if (inv === 0) continue;
            const s = base + pos4![i];
            const e = base + pos4![i + 1];
            const r = sums[e] - sums[s];
            const g = sums[e + 1] - sums[s + 1];
            const b = sums[e + 2] - sums[s + 2];
            explained += (r * r + g * g + b * b) * inv;
          }
        }
        sum = stripTotalSq - explained;
      } else {
        for (let i = 1; i <= cells; i++) {
          const at = i === cells ? length : Math.max(0, Math.min(length, cuts[i] + shift));
          positions![i] = Math.max(positions![i - 1], at);
        }
        for (let line = first; line < last; line++) {
          const base = line * lineStride;
          for (let i = 1; i <= cells; i++)
            sum += intervalEnergy(sums, base, positions![i - 1], positions![i]);
        }
      }
      const nearer = !anchor && Math.abs(shift) < Math.abs(best);
      if (sum < least - TIE || (sum <= least + TIE && nearer)) {
        best = shift;
        least = sum;
      }
    }
    shifts.push(best);
    energy += least;
  }
  return { shifts, energy, options: high - low + 1 };
}

/** The image with each strip moved back by its shift: out(p) = in(p + shift). */
function unshear(
  image: GridImageView,
  vertical: boolean,
  across: readonly number[],
  shifts: readonly number[],
): GridImageView {
  return shiftedGridImage(image, {
    axis: vertical ? PixelGridSamplingAxis.Vertical : PixelGridSamplingAxis.Horizontal,
    bands: [0, vertical ? image.height : image.width],
    across,
    shifts: [shifts],
  });
}

const moved = (shifts: readonly number[]) => shifts.some(Boolean);

/** A grid read through strip shifts. */
export interface StripShear {
  /** The image with every strip moved back by its shift. */
  straight: GridImageView;
  /** Nats the shifts cost: each strip names one of its options. */
  cost: number;
  /** The image straightened by the anti-phase search, for the twin. */
  twin: () => GridImageView;
}

/** The grid's strip shifts, or null when no strip moves. */
export function stripShear(
  strips: StripImage,
  cutsX: readonly number[],
  cutsY: readonly number[],
): StripShear | null {
  const { image } = strips;
  const columns = stripShifts(strips.prefix(false), cutsX, cutsY);
  const once = moved(columns.shifts) ? unshear(image, false, cutsY, columns.shifts) : image;
  const rows = stripShifts(
    once === image ? strips.prefix(true) : linePrefix(once, true),
    cutsY,
    cutsX,
  );
  if (!moved(columns.shifts) && !moved(rows.shifts)) return null;
  const straight = moved(rows.shifts) ? unshear(once, true, cutsX, rows.shifts) : once;
  const cost =
    (cutsY.length - 1) * Math.log(columns.options) + (cutsX.length - 1) * Math.log(rows.options);
  const twin = () => {
    const columnTwin = stripShifts(strips.prefix(false), cutsX, cutsY, columns.shifts);
    const twinOnce = unshear(image, false, cutsY, columnTwin.shifts);
    const rowTwin = stripShifts(linePrefix(twinOnce, true), cutsY, cutsX, rows.shifts);
    return unshear(twinOnce, true, cutsX, rowTwin.shifts);
  };
  return { straight, cost, twin };
}

/** Uniform cuts over the same extent at `factor` times the pitch. */
export function offPitch(cuts: readonly number[], factor: number): number[] | null {
  const first = cuts[0],
    last = cuts[cuts.length - 1];
  const cells = Math.round((cuts.length - 1) / factor);
  if (cells < MIN_OFF_PITCH_CELLS || (last - first) / cells < MIN_OFF_PITCH) return null;
  return Array.from({ length: cells + 1 }, (_, i) =>
    Math.round(first + ((last - first) * i) / cells),
  );
}

/** Phase evidence, per sample, of one axis's strip search: its shifts against their anti-phase. */
function axisEvidence(prefix: LinePrefix, cuts: readonly number[], across: readonly number[]) {
  const samples = prefix.lines.length * prefix.length * CHANNELS;
  const best = stripShifts(prefix, cuts, across);
  const anti = stripShifts(prefix, cuts, across, best.shifts);
  return (
    HALF *
    Math.log((anti.energy / samples + RESIDUAL_FLOOR) / (best.energy / samples + RESIDUAL_FLOOR))
  );
}

export type ChanceEvidenceStop = (lowerBound: number) => boolean;
/** Raw per-axis/per-factor measurements; totals depend on the caller's incumbent. */
export type ChanceEvidenceFragments = (number | undefined)[];

/**
 * Phase evidence the strip search finds without the grid, per sample: on each axis, the most it
 * finds at the off-pitch factors, averaged over the two axes.
 */
export function chanceEvidence(
  strips: StripImage,
  cutsX: readonly number[],
  cutsY: readonly number[],
  stopIfCannotWin?: ChanceEvidenceStop,
  fragments?: ChanceEvidenceFragments,
): number {
  const axes = [false, true] as const;
  let total = 0,
    remaining = axes.length * OFF_PITCH_FACTORS.length,
    slot = 0;
  for (const vertical of axes) {
    const cuts = vertical ? cutsY : cutsX,
      across = vertical ? cutsX : cutsY;
    let most = 0;
    for (const factor of OFF_PITCH_FACTORS) {
      const off = offPitch(cuts, factor);
      if (off) {
        let value = fragments?.[slot];
        if (value === undefined) {
          value = axisEvidence(strips.prefix(vertical), off, across);
          if (fragments) fragments[slot] = value;
        }
        most = Math.max(most, value);
      }
      slot++;
      remaining--;
      if (stopIfCannotWin && remaining > 0) {
        const lowerBound = (total + most) * HALF;
        if (Number.isFinite(lowerBound) && lowerBound >= 0 && stopIfCannotWin(lowerBound))
          return Infinity;
      }
    }
    total += most;
  }
  return total * HALF;
}
