/**
 * Grid arbitration via description-length (MDL).
 *
 * GridEvidenceReader shares the image description, line prefixes and distinct readings across
 * arbitration, corroboration and consensus selection for one evaluation view.
 */

import type { PixelBuffer } from "./base.ts";
import { MAX_RECOVERED_GRID_SIZE, pixelGridCuts } from "./grid.ts";
import { snapLatticeCuts } from "./grid-cut-snap.ts";
import {
  CutModel,
  describeImage,
  descriptionLength,
  pixelLength,
  type DescribedImage,
  type GridCuts,
} from "./grid-description-length.ts";
import { fieldChanceEvidence, phaseField } from "./grid-phase-field.ts";
import {
  chanceEvidence,
  StripImage,
  stripShear,
  type ChanceEvidenceFragments,
  type ChanceEvidenceStop,
  type StripShear,
} from "./grid-strip-shift.ts";
import {
  PixelationAlgorithm,
  type PixelGridAnalysis,
  type PixelGridSamplingStage,
} from "./types.ts";

/**
 * One decision over every proposed grid and the passthrough. Each proposal is read in the ways
 * its cuts allow, and the reading that scores best stands: an edge mesh as placed; a lattice as
 * cut or with its cuts snapped to the nearest edges (leaving every cut in place is one of the
 * snaps, so the offsets have to pay for themselves); and either of them through strip shifts (see
 * grid-strip-shift) or a phase field (see grid-phase-field), described on the straightened image
 * and paying for the shifts. Every reading carries three numbers:
 *
 * - its description length of the input (see grid-description-length);
 * - the length of its twin: the same model with every cut moved half a cell, onto the cell
 *   middles. A real grid is phase-locked, so its twin describes the input markedly worse; a
 *   grid the content ignores (photos, gradients, a finer or coarser octave of the true grid that
 *   only partly lines up) describes it about as well at either phase. Cuts placed on edges
 *   chose their positions from the input, so their twin settles on edges the same way; it may
 *   not settle on the reading's own cuts, or it would no longer stand at the other phase. The
 *   twin of a strip-shifted reading shifts every strip into the anti-phase of its own shift.
 * - its chance evidence: the phase evidence its strip search finds at pitches the content does
 *   not have, which the reading does not count as its own (none for unshifted readings).
 *
 * A reading scores its length less PHASE_EVIDENCE_WEIGHT times its phase evidence (the twin's
 * length less its own and its chance evidence), so among lattices that describe the image about
 * equally, the one the content is locked to wins. The passthrough carries no phase evidence and
 * scores the shorter of two descriptions without a recovered grid, less NULL_MARGIN:
 *
 * - the image as it is, one cell per pixel (native pixel art and drawings), and
 * - the best length any proposal reaches at the worse of its two phases, less the phase evidence
 *   its search finds by chance: what a lattice explains whatever its phase (smooth photos and
 *   gradients), or with shifts that find a phase on any content, is no evidence of a grid.
 *
 * Phase evidence has to come from every cut, which also settles octaves. Split a reading's cuts
 * into OCTAVE_CLASSES (every second cut, every third cut) and moving one class to the cell
 * middles should lose about its share of the twin's evidence. A finer octave of a coarser grid,
 * such as a lattice at half the pitch of a textured upscale, has a class inside the coarser
 * cells, which moves for free: the shortfall of the least evident class from its share is
 * evidence the reading does not own, and it adds to the reading's score.
 *
 * Geometries are admitted by the strongest proposal's confidence; every cut model for an
 * admitted geometry competes on the same score, independently of its proposer's confidence.
 */
const PHASE_EVIDENCE_WEIGHT = 1.1;
/** Nats per sample the passthrough is preferred by. */
const NULL_MARGIN = 0.03;
/**
 * Cells per axis a grid needs: with fewer, a few large features can line up with the cuts by
 * chance and pass for phase evidence.
 */
const MIN_CELLS = 8;
const STRONG_GRID_CONFIDENCE = 0.9;
const DISTINCT_GEOMETRY_CONFIDENCE_GAP = 0.5;
/** Every how many cuts the octave classes take. */
const OCTAVE_CLASSES = [2, 3] as const;
const HALF = 0.5;

/** A grid reading: the hypothesis with its cuts, its length and its twin's, per sample. */
export interface GridEvidence {
  grid: PixelGridAnalysis;
  length: number;
  twin: number;
  /** Phase evidence, per sample, the reading's strip search finds by chance. */
  chance: number;
  /** The image the reading describes: the input, or its straightened strips. */
  frame: () => DescribedImage;
}

export interface ArbitratedGrid {
  grid: PixelGridAnalysis;
  /** Description length per sample, in nats. */
  length: number;
  /** The decision's score, per sample; lower is better. */
  score: number;
}

export const phaseScore = (reading: Pick<GridEvidence, "length" | "twin" | "chance">) =>
  reading.length - PHASE_EVIDENCE_WEIGHT * (reading.twin - reading.length - reading.chance);

/** The cuts moved half a cell: one cut at each cell middle, inside the same extent. */
export function twinCuts(cuts: readonly number[]): number[] {
  const last = cuts[cuts.length - 1];
  const twin = [0];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const middle = Math.round((cuts[i] + cuts[i + 1]) * HALF);
    if (middle > twin[twin.length - 1] && middle < last) twin.push(middle);
  }
  twin.push(last);
  return twin;
}

/** The cuts with every `period`th inner cut, from the `phase`th, moved to its cell's middle. */
export function classTwinCuts(cuts: readonly number[], period: number, phase: number): number[] {
  const twin = [...cuts];
  const cells = cuts.length - 1;
  for (let i = 1; i < cells; i++)
    if (i % period === phase) twin[i] = Math.round((cuts[i] + cuts[i + 1]) * HALF);
  for (let i = 1; i <= cells; i++) if (twin[i] <= twin[i - 1]) twin[i] = twin[i - 1] + 1;
  return twin;
}

/** Phase evidence, per sample, the reading's cuts miss from their least evident class. */
export function octaveShortfall(
  frame: DescribedImage,
  cutsX: readonly number[],
  cutsY: readonly number[],
): number {
  const length = (x: readonly number[], y: readonly number[]) =>
    descriptionLength(frame, { cutsX: x, cutsY: y, model: CutModel.Lattice });
  const own = length(cutsX, cutsY);
  const evidence = length(twinCuts(cutsX), twinCuts(cutsY)) - own;
  let shortfall = 0;
  for (const period of OCTAVE_CLASSES) {
    let least = Infinity;
    for (let phase = 0; phase < period; phase++)
      least = Math.min(
        least,
        length(classTwinCuts(cutsX, period, phase), classTwinCuts(cutsY, period, phase)) - own,
      );
    shortfall = Math.max(shortfall, evidence - period * least);
  }
  return shortfall;
}

function cutsOf(image: PixelBuffer, grid: PixelGridAnalysis) {
  return {
    cutsX: [...(grid.cutsX ?? pixelGridCuts(image.width, grid.cellWidth, grid.offsetX))],
    cutsY: [...(grid.cutsY ?? pixelGridCuts(image.height, grid.cellHeight, grid.offsetY))],
  };
}

const keyOf = (cutsX: readonly number[], cutsY: readonly number[]) =>
  `${cutsX.join(",")}|${cutsY.join(",")}`;

/** The twin of cuts placed on edges: settled on edges the same way, but never on its own cuts. */
function settledTwin(
  image: PixelBuffer,
  cutsX: readonly number[],
  cutsY: readonly number[],
  model: CutModel,
): GridCuts {
  const settled = snapLatticeCuts(image, twinCuts(cutsX), twinCuts(cutsY), {
    x: cutsX,
    y: cutsY,
  });
  return {
    cutsX: settled.x.cuts,
    cutsY: settled.y.cuts,
    model,
    radiusX: settled.x.radius,
    radiusY: settled.y.radius,
  };
}

interface Reading {
  cuts: GridCuts;
  length: number;
  twin: number;
  chance: number;
  frame: () => DescribedImage;
  /** Compact inverse steps into the full source, independent of the scoring crop. */
  sampling?: readonly PixelGridSamplingStage[];
}

/** The proposal as placed or snapped, with the twin to measure it against. */
function placedReading(
  image: PixelBuffer,
  described: DescribedImage,
  grid: PixelGridAnalysis,
  cutsX: number[],
  cutsY: number[],
): { cuts: GridCuts; length: number; twin: () => GridCuts } {
  if (grid.algorithm === PixelationAlgorithm.EdgeGrid) {
    const cuts = { cutsX, cutsY, model: CutModel.Free };
    return {
      cuts,
      length: descriptionLength(described, cuts),
      twin: () => settledTwin(image, cutsX, cutsY, CutModel.Free),
    };
  }
  const lattice = { cutsX, cutsY, model: CutModel.Lattice };
  const latticeLength = descriptionLength(described, lattice);
  const snap = snapLatticeCuts(image, cutsX, cutsY);
  const snapped = {
    cutsX: snap.x.cuts,
    cutsY: snap.y.cuts,
    model: CutModel.Snapped,
    radiusX: snap.x.radius,
    radiusY: snap.y.radius,
  };
  const snappedLength = descriptionLength(described, snapped);
  if (latticeLength <= snappedLength)
    return {
      cuts: lattice,
      length: latticeLength,
      twin: () => ({ cutsX: twinCuts(cutsX), cutsY: twinCuts(cutsY), model: CutModel.Lattice }),
    };
  return {
    cuts: snapped,
    length: snappedLength,
    twin: () => settledTwin(image, snap.x.cuts, snap.y.cuts, CutModel.Snapped),
  };
}

interface ShiftedReading {
  shear: StripShear;
  frame: () => DescribedImage;
  twin: () => DescribedImage;
  chance: (stopIfCannotWin?: ChanceEvidenceStop) => number;
}

/** The correction search and sampled colors depend on geometry, independently of the cut model. */
function shiftedReadings(
  strips: StripImage,
  cutsX: number[],
  cutsY: number[],
): readonly ShiftedReading[] {
  const field = phaseField(strips, cutsX, cutsY);
  const shifted: {
    shear: StripShear | null;
    chance: (stopIfCannotWin?: ChanceEvidenceStop, fragments?: ChanceEvidenceFragments) => number;
  }[] = [
    {
      shear: stripShear(strips, cutsX, cutsY),
      chance: (stop, fragments) => chanceEvidence(strips, cutsX, cutsY, stop, fragments),
    },
    {
      shear: field,
      chance: (stop, fragments) =>
        fieldChanceEvidence(strips, cutsX, cutsY, field!.bandsX, field!.bandsY, stop, fragments),
    },
  ];
  return shifted.flatMap(({ shear, chance }) => {
    if (!shear) return [];
    let frame: DescribedImage | undefined,
      twin: DescribedImage | undefined,
      evidence: number | undefined,
      fragments: ChanceEvidenceFragments | undefined;
    return [
      {
        shear,
        frame: () => (frame ??= describeImage(shear.straight)),
        twin: () => (twin ??= describeImage(shear.twin())),
        chance: (stop) => {
          if (evidence !== undefined) return evidence;
          const measured = chance(stop, (fragments ??= []));
          // A stopped measurement is not a reusable exact value for another cut model.
          if (measured !== Infinity) evidence = measured;
          return measured;
        },
      },
    ];
  });
}

interface ArbitrationBounds {
  passthrough: number;
  score: number;
}

function unshiftedReadingOf(
  strips: StripImage,
  described: DescribedImage,
  grid: PixelGridAnalysis,
  cutsX: number[],
  cutsY: number[],
): Reading {
  const placed = placedReading(strips.image, described, grid, cutsX, cutsY);
  return {
    cuts: placed.cuts,
    length: placed.length,
    twin: descriptionLength(described, placed.twin()),
    chance: 0,
    frame: () => described,
    sampling: strips.image.sampling,
  };
}

function applyShiftedReadings(
  base: Reading,
  grid: PixelGridAnalysis,
  cutsX: number[],
  cutsY: number[],
  shifted: () => readonly ShiftedReading[],
  bounds?: ArbitrationBounds,
): { reading: Reading; exact: boolean } {
  let best = base;
  let exact = true;
  const cuts = {
    cutsX,
    cutsY,
    model: grid.algorithm === PixelationAlgorithm.EdgeGrid ? CutModel.Free : CutModel.Lattice,
  };
  for (const { shear, frame, twin, chance } of shifted()) {
    const straight = frame();
    const cost = shear.cost / straight.samples;
    const length = descriptionLength(straight, cuts) + cost;
    // If straightening + paying shift cost fails to improve description length over the
    // incumbent reading AND cannot lower passthrough, skip expensive anti-phase twin evaluation.
    if (bounds && length >= best.length && length >= bounds.passthrough) {
      exact = false;
      continue;
    }
    const reading: Reading = {
      cuts,
      length,
      twin: descriptionLength(twin(), cuts) + cost,
      chance: 0,
      frame,
      sampling: shear.straight.sampling,
    };
    // Chance evidence only adds to a score, so it is measured only for a reading that could win.
    const optimistic = phaseScore(reading),
      incumbent = phaseScore(best);
    if (optimistic >= incumbent) continue;
    // When called from arbitrateGrids: if this reading can neither lower passthrough nor beat the
    // best known global score even with zero chance evidence, skip measuring chance evidence.
    if (bounds && reading.length >= bounds.passthrough && optimistic >= bounds.score) {
      exact = false;
      continue;
    }
    const canBound =
      Number.isFinite(reading.length) &&
      Number.isFinite(reading.twin) &&
      Number.isFinite(optimistic) &&
      Number.isFinite(incumbent);
    const globalCanBound =
      canBound &&
      bounds !== undefined &&
      reading.length >= bounds.passthrough &&
      Number.isFinite(bounds.score);
    const effectiveCeiling = globalCanBound ? Math.min(incumbent, bounds!.score) : incumbent;
    reading.chance = chance(
      canBound
        ? (lowerBound) =>
            phaseScore({ length: reading.length, twin: reading.twin, chance: lowerBound }) >=
            effectiveCeiling
        : undefined,
    );
    if (globalCanBound && reading.chance === Infinity && effectiveCeiling < incumbent) exact = false;
    if (phaseScore(reading) < incumbent) best = reading;
  }
  return { reading: best, exact };
}

/**
 * When Pass 1 (placed readings) already finds a strongly phase-locked grid, non-coarser proposals
 * that trail far behind do not need strip-shift / phase-field searches. Coarser proposals are
 * always allowed to run shifted models because a drifted or block-reset grid can look locked at a
 * finer octave before straightening.
 */
const STRONG_PLACED_EVIDENCE = 0.2;
const STRONG_PLACED_MARGIN = 0.15;
const STRONG_PLACED_SHIFT_WINDOW = 0.3;
const COARSER_CELL_RATIO = 0.85;

interface AdmittedProposal {
  grid: PixelGridAnalysis;
  cutsX: number[];
  cutsY: number[];
  columns: number;
  rows: number;
  geometry: string;
  key: string;
}

/** Reuse one evaluation view's descriptions and distinct readings during Auto's decision. */
export class GridEvidenceReader {
  private readonly described: DescribedImage;
  private readonly strips: StripImage;
  private readonly pixels: number;
  private readonly placedReadings = new Map<string, Reading>();
  private readonly readings = new Map<string, Reading>();

  constructor(private readonly image: PixelBuffer) {
    this.described = describeImage(image);
    this.strips = new StripImage(image);
    this.pixels = pixelLength(this.described);
  }

  private admit(grids: readonly PixelGridAnalysis[]): AdmittedProposal[] {
    const { image } = this;
    const seen = new Set<string>();
    const ordered = grids
      .map((grid) => {
        const { cutsX, cutsY } = cutsOf(image, grid);
        const model =
          grid.algorithm === PixelationAlgorithm.EdgeGrid ? CutModel.Free : CutModel.Lattice;
        const geometry = keyOf(cutsX, cutsY);
        return { grid, cutsX, cutsY, geometry, key: `${model}:${geometry}` };
      })
      .sort(
        (a, b) =>
          b.grid.confidence - a.grid.confidence ||
          a.key.localeCompare(b.key) ||
          (a.grid.algorithm ?? "").localeCompare(b.grid.algorithm ?? "") ||
          a.grid.cellWidth - b.grid.cellWidth ||
          a.grid.cellHeight - b.grid.cellHeight ||
          a.grid.offsetX - b.grid.offsetX ||
          a.grid.offsetY - b.grid.offsetY,
      );
    const admitted: AdmittedProposal[] = [];
    const admittedGeometries = new Set<string>();
    let bestConfidence = -Infinity;
    for (const { grid, cutsX, cutsY, geometry, key } of ordered) {
      const columns = cutsX.length - 1,
        rows = cutsY.length - 1;
      if (Math.min(columns, rows) < MIN_CELLS || Math.max(columns, rows) > MAX_RECOVERED_GRID_SIZE)
        continue;
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        !admittedGeometries.has(geometry) &&
        admitted.length > 0 &&
        bestConfidence >= STRONG_GRID_CONFIDENCE &&
        bestConfidence - grid.confidence >= DISTINCT_GEOMETRY_CONFIDENCE_GAP
      )
        continue;
      admittedGeometries.add(geometry);
      admitted.push({ grid, cutsX, cutsY, columns, rows, geometry, key });
      bestConfidence = Math.max(bestConfidence, grid.confidence);
    }
    return admitted;
  }

  private toEvidence(proposal: AdmittedProposal, reading: Reading): GridEvidence {
    const { grid, columns, rows } = proposal;
    const { cuts, length, twin, chance, frame, sampling } = reading;
    return {
      grid: {
        ...grid,
        width: columns,
        height: rows,
        cutsX: [...cuts.cutsX],
        cutsY: [...cuts.cutsY],
        sampling,
      },
      length,
      twin,
      chance,
      frame,
    };
  }

  read(grids: readonly PixelGridAnalysis[]): { readings: GridEvidence[]; pixels: number } {
    const { described, strips } = this;
    const admitted = this.admit(grids);
    // Only pending models of the same geometry need shared auxiliary descriptions. Release
    // those once both models are read; persistent readings retain only their winning frame.
    const pending = new Map<string, Set<string>>();
    const corrections = new Map<string, readonly ShiftedReading[]>();
    for (const { geometry, key } of admitted) {
      if (this.readings.has(key)) continue;
      const models = pending.get(geometry) ?? new Set<string>();
      models.add(key);
      pending.set(geometry, models);
    }
    const readings: GridEvidence[] = [];
    for (const proposal of admitted) {
      const { grid, cutsX, cutsY, geometry, key } = proposal;
      let reading = this.readings.get(key);
      if (!reading) {
        let base = this.placedReadings.get(key);
        if (!base) {
          base = unshiftedReadingOf(strips, described, grid, cutsX, cutsY);
          this.placedReadings.set(key, base);
        }
        reading = applyShiftedReadings(base, grid, cutsX, cutsY, () => {
          if (grid.placed) return [];
          let shifted = corrections.get(geometry);
          if (!shifted) {
            shifted = shiftedReadings(strips, cutsX, cutsY);
            if (pending.get(geometry)!.size > 1) corrections.set(geometry, shifted);
          }
          return shifted;
        }).reading;
        this.readings.set(key, reading);
        const models = pending.get(geometry)!;
        models.delete(key);
        if (!models.size) corrections.delete(geometry);
      }
      readings.push(this.toEvidence(proposal, reading));
    }
    return { readings, pixels: this.pixels };
  }

  /**
   * Two-pass arbitration: evaluate cheap placed readings first to tighten passthrough and global
   * score bounds before running expensive strip-shift / phase-field / chance-evidence searches.
   */
  arbitrate(grids: readonly PixelGridAnalysis[]): ArbitratedGrid | null {
    const { described, strips } = this;
    const admitted = this.admit(grids);
    if (!admitted.length) return null;

    // Pass 1: placed readings (or cached full readings) for every admitted candidate.
    const pass1: { proposal: AdmittedProposal; reading: Reading; complete: boolean }[] = [];
    let passthrough = this.pixels;
    for (const proposal of admitted) {
      const { grid, cutsX, cutsY, key } = proposal;
      const cached = this.readings.get(key);
      if (cached) {
        pass1.push({ proposal, reading: cached, complete: true });
        passthrough = Math.min(passthrough, Math.max(cached.length, cached.twin - cached.chance));
        continue;
      }
      let base = this.placedReadings.get(key);
      if (!base) {
        base = unshiftedReadingOf(strips, described, grid, cutsX, cutsY);
        this.placedReadings.set(key, base);
      }
      const complete = !!grid.placed;
      if (complete) this.readings.set(key, base);
      pass1.push({ proposal, reading: base, complete });
      passthrough = Math.min(passthrough, Math.max(base.length, base.twin));
    }

    let bestPlaced: { proposal: AdmittedProposal; reading: Reading } | null = null;
    let bestScore = passthrough - NULL_MARGIN;
    for (const entry of [...pass1].sort((a, b) => phaseScore(a.reading) - phaseScore(b.reading))) {
      const phase = phaseScore(entry.reading);
      if (phase >= bestScore) break;
      const { cutsX, cutsY } = entry.reading.cuts;
      const total = phase + octaveShortfall(entry.reading.frame(), cutsX, cutsY);
      if (total < bestScore) {
        bestPlaced = { proposal: entry.proposal, reading: entry.reading };
        bestScore = total;
      }
    }

    const strongPlaced =
      bestPlaced !== null &&
      bestPlaced.reading.twin - bestPlaced.reading.length >= STRONG_PLACED_EVIDENCE &&
      bestScore < passthrough - NULL_MARGIN - STRONG_PLACED_MARGIN;

    // Pass 2: evaluate shifted models for candidates that can still compete.
    // Under a strongly locked placed winner, keep at most the best placed candidate per
    // (columns, rows) size within the shift window so duplicate offsets do not repeat shifts.
    const bestPlacedKeyBySize = new Map<string, { key: string; score: number }>();
    if (strongPlaced) {
      for (const entry of pass1) {
        if (entry.complete) continue;
        const sizeKey = `${entry.proposal.columns}x${entry.proposal.rows}`;
        const ps = phaseScore(entry.reading);
        const prev = bestPlacedKeyBySize.get(sizeKey);
        if (!prev || ps < prev.score) bestPlacedKeyBySize.set(sizeKey, { key: entry.proposal.key, score: ps });
      }
    }
    const pending = new Map<string, Set<string>>();
    const corrections = new Map<string, readonly ShiftedReading[]>();
    const needShift = new Set<string>();
    for (const entry of pass1) {
      if (entry.complete) continue;
      if (
        strongPlaced &&
        entry.proposal.columns >= bestPlaced!.proposal.columns * COARSER_CELL_RATIO &&
        entry.proposal.rows >= bestPlaced!.proposal.rows * COARSER_CELL_RATIO &&
        (phaseScore(entry.reading) > bestScore + STRONG_PLACED_SHIFT_WINDOW ||
          bestPlacedKeyBySize.get(`${entry.proposal.columns}x${entry.proposal.rows}`)?.key !==
            entry.proposal.key)
      )
        continue;
      const { geometry, key } = entry.proposal;
      needShift.add(key);
      const models = pending.get(geometry) ?? new Set<string>();
      models.add(key);
      pending.set(geometry, models);
    }

    const bounds: ArbitrationBounds = { passthrough, score: bestScore };
    const readings: GridEvidence[] = [];
    for (const entry of pass1) {
      const { proposal } = entry;
      let reading = entry.reading;
      if (needShift.has(proposal.key)) {
        const { grid, cutsX, cutsY, geometry, key } = proposal;
        const result = applyShiftedReadings(
          reading,
          grid,
          cutsX,
          cutsY,
          () => {
            let shifted = corrections.get(geometry);
            if (!shifted) {
              shifted = shiftedReadings(strips, cutsX, cutsY);
              if (pending.get(geometry)!.size > 1) corrections.set(geometry, shifted);
            }
            return shifted;
          },
          bounds,
        );
        reading = result.reading;
        if (result.exact) this.readings.set(key, reading);
        const models = pending.get(geometry)!;
        models.delete(key);
        if (!models.size) corrections.delete(geometry);
        bounds.passthrough = Math.min(
          bounds.passthrough,
          Math.max(reading.length, reading.twin - reading.chance),
        );
        bounds.score = Math.min(bounds.score, bounds.passthrough - NULL_MARGIN);
      }
      readings.push(this.toEvidence(proposal, reading));
    }

    let finalPassthrough = this.pixels;
    for (const reading of readings)
      finalPassthrough = Math.min(
        finalPassthrough,
        Math.max(reading.length, reading.twin - reading.chance),
      );
    let best: GridEvidence | null = null;
    let score = finalPassthrough - NULL_MARGIN;
    for (const reading of [...readings].sort((a, b) => phaseScore(a) - phaseScore(b))) {
      const phase = phaseScore(reading);
      if (phase >= score) break;
      const { cutsX, cutsY } = reading.grid;
      const total = phase + octaveShortfall(reading.frame(), cutsX!, cutsY!);
      if (total < score) {
        best = reading;
        score = total;
      }
    }
    if (!best) return null;
    const share = Math.max(0, Math.min(1, (best.twin - best.length) / best.twin));
    return {
      grid: { ...best.grid, confidence: Math.max(best.grid.confidence, share), reliable: true },
      length: best.length,
      score,
    };
  }
}

/**
 * The best-scoring grid among the proposals, or null when the passthrough scores lower. The
 * winner's confidence is the larger of its proposer's and the share of its twin's length that
 * its phase saves.
 */
export function arbitrateGrids(
  image: PixelBuffer,
  grids: readonly PixelGridAnalysis[],
  evidence = new GridEvidenceReader(image),
): ArbitratedGrid | null {
  return evidence.arbitrate(grids);
}
