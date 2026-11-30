import type { PixelBuffer } from "./base.ts";
import { imageStepProfiles } from "./grid-step-profiles.ts";

/**
 * A lattice whose cuts each moved to the strongest colour step within `radius` pixels: the cell
 * count of a regular grid with the cut positions of the raster that rounded it. A cut with no
 * stronger step nearby, as in a flat border, stays where the lattice put it. A cut only moves
 * where the cell before it stays within CELL_SPREAD of the pitch, so a strong edge inside a cell
 * (a highlight, an outline) cannot squeeze one cell and stretch the next.
 */
/** Share of a cell a cut may move. */
const SNAP_SHARE = 0.25;
/** Share of the pitch a snapped cell may differ from it. */
const CELL_SPREAD = 0.25;
const NO_STEP = -1;

export interface SnappedAxis {
  cuts: number[];
  /** Pixels each cut could move either way. */
  radius: number;
}

/** Positions per axis a snapped cut may not take. */
export interface AvoidedCuts {
  x: readonly number[];
  y: readonly number[];
}

function snapAxis(
  profile: Float64Array,
  cuts: readonly number[],
  avoid: readonly number[],
): SnappedAxis {
  const cells = cuts.length - 1;
  const pitch = (cuts[cells] - cuts[0]) / cells;
  const radius = Math.max(1, Math.floor(pitch * SNAP_SHARE));
  const avoided = new Set(avoid);
  const strength = (at: number) => (avoided.has(at) ? NO_STEP : profile[at]);
  // Rounded outwards: at a small pitch, whole pixels must still cover the cells' own spread.
  const narrowest = Math.max(1, Math.floor((1 - CELL_SPREAD) * pitch)),
    widest = Math.ceil((1 + CELL_SPREAD) * pitch);
  const snapped = [...cuts];
  for (let i = 1; i < cells; i++) {
    const low = Math.max(cuts[i] - radius, snapped[i - 1] + narrowest),
      high = Math.min(cuts[i] + radius, cuts[i + 1] - 1, snapped[i - 1] + widest);
    if (low > high) continue;
    let best = Math.min(Math.max(cuts[i], low), high);
    for (let at = low; at <= high; at++) if (strength(at) > strength(best)) best = at;
    snapped[i] = best;
  }
  return { cuts: snapped, radius };
}

export function snapLatticeCuts(
  image: PixelBuffer,
  cutsX: readonly number[],
  cutsY: readonly number[],
  avoid: AvoidedCuts = { x: [], y: [] },
): { x: SnappedAxis; y: SnappedAxis } {
  const profile = imageStepProfiles(image);
  return {
    x: snapAxis(profile.x, cutsX, avoid.x),
    y: snapAxis(profile.y, cutsY, avoid.y),
  };
}
