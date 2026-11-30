import type { PixelBuffer } from "./base.ts";
import { assertDimension, assertPixelBuffer } from "./base.ts";
import { protectPixelationContours } from "./contours.ts";
import { smoothPixelation } from "./denoise.ts";
import { blockPartition } from "./grid.ts";
import { prepareGridSampling } from "./grid-sampling.ts";
import { kuwaharaPrepass, resizeCrisp2Means, resizeLanczos } from "./kuwahara.ts";
import { runPixeloe } from "./line-guided/pixeloe-entry.ts";
import { resizeMostFrequent } from "./most-frequent.ts";
import {
  applyOutlinePrepass,
  DEFAULT_LINE_GUIDE,
  runsStockPixeloe,
} from "./outline-prepass.ts";
import { cleanStraySpeckles, removeOrphanPixels } from "./orphan-pixels.ts";
import { snapPalette } from "./palette-snap.ts";
import { settlePixelAlpha } from "./pixel-alpha.ts";
import {
  detectWithAlgorithm,
  detectWithAlgorithmAsync,
  recoverWithGrid,
} from "./pixelation-algorithm-registry.ts";
import { resizeBox, resizeNearest } from "./resize.ts";
import { samplePixelation } from "./sampling.ts";
import {
  OutlinePrepass,
  PixelationAlgorithm,
  PixelationDither,
  PixelationMethod,
  PixelationMode,
} from "./types.ts";
import type {
  PixelateOptions,
  PixelationSize,
  PixelGridAnalysis,
} from "./types.ts";

const WORKING_SCALE = 4;
const MAX_WORKING_PIXELS = 1_048_576;
const MAX_OUTLINE_STRENGTH = 100;

interface ResizePlan {
  kind: "resize";
  source: PixelBuffer;
  working: PixelBuffer;
  target: PixelationSize;
  preferBlockPicker: boolean;
  grid?: PixelGridAnalysis;
}

interface GridPlan {
  kind: "grid";
  source: PixelBuffer;
  working: PixelBuffer;
  target: PixelationSize;
  grid: PixelGridAnalysis;
}

type PixelationPlan = ResizePlan | GridPlan;

interface PipelineContext {
  plan: PixelationPlan;
  options: PixelateOptions;
  method: PixelationMethod;
  prepass: OutlinePrepass;
  alphaMode: "straight" | "premultiplied";
  outlineStrength: number;
}

type SamplerFn = (image: PixelBuffer, ctx: PipelineContext) => PixelBuffer;

function prepareSource(
  image: PixelBuffer,
  target: PixelationSize,
  outlineStrength: number,
): PixelBuffer {
  const scale = Math.min(
    WORKING_SCALE,
    Math.sqrt(MAX_WORKING_PIXELS / (target.width * target.height)),
  );
  const width = Math.min(image.width, Math.max(1, Math.ceil(target.width * scale)));
  const height = Math.min(image.height, Math.max(1, Math.ceil(target.height * scale)));
  const working =
    image.width === width && image.height === height
      ? image
      : resizeBox(image, width, height, "premultiplied");
  return protectPixelationContours(working, outlineStrength);
}

function uniformBlocks(image: PixelBuffer, target: PixelationSize): PixelGridAnalysis {
  return {
    ...blockPartition(image, target.width, target.height),
    confidence: 1,
    reliable: true,
    algorithm: PixelationAlgorithm.UniformGrid,
  };
}

function withContourPrep(image: PixelBuffer, ctx: PipelineContext, alwaysPrepare: boolean): PixelBuffer {
  return alwaysPrepare || ctx.outlineStrength > 0
    ? prepareSource(image, ctx.plan.target, ctx.outlineStrength)
    : image;
}

/**
 * Strategy table for target-size samplers (`Working Image -> Target Grid`).
 * Adding a new resize algorithm only requires registering an entry here.
 */
const RESIZE_SAMPLERS: Record<PixelationMethod, SamplerFn> = {
  [PixelationMethod.Crisp]: (image, ctx) =>
    resizeCrisp2Means(image, ctx.plan.target.width, ctx.plan.target.height, ctx.outlineStrength),
  [PixelationMethod.Lanczos]: (image, ctx) =>
    resizeLanczos(
      withContourPrep(image, ctx, false),
      ctx.plan.target.width,
      ctx.plan.target.height,
      Boolean(ctx.options.kuwahara),
    ),
  [PixelationMethod.Nearest]: (image, ctx) =>
    resizeNearest(withContourPrep(image, ctx, false), ctx.plan.target.width, ctx.plan.target.height),
  [PixelationMethod.Box]: (image, ctx) =>
    resizeBox(
      withContourPrep(image, ctx, false),
      ctx.plan.target.width,
      ctx.plan.target.height,
      ctx.alphaMode,
    ),
  [PixelationMethod.MostFrequent]: (image, ctx) =>
    resizeMostFrequent(
      withContourPrep(image, ctx, false),
      ctx.plan.target.width,
      ctx.plan.target.height,
    ),
  [PixelationMethod.Dominant]: (image, ctx) =>
    samplePixelation(
      withContourPrep(image, ctx, true),
      ctx.plan.target.width,
      ctx.plan.target.height,
      PixelationMethod.Dominant,
    ),
  [PixelationMethod.Structure]: (image, ctx) =>
    samplePixelation(
      withContourPrep(image, ctx, true),
      ctx.plan.target.width,
      ctx.plan.target.height,
      PixelationMethod.Structure,
    ),
  [PixelationMethod.TwoStage]: (image, ctx) =>
    samplePixelation(
      withContourPrep(image, ctx, false),
      ctx.plan.target.width,
      ctx.plan.target.height,
      PixelationMethod.TwoStage,
    ),
};

/** Stage 0: normalize Convert, CustomSize, and RecoverGrid into one of two concrete plans. */
function buildPlan(
  image: PixelBuffer,
  options: PixelateOptions,
  method: PixelationMethod,
  detectedGrid?: PixelGridAnalysis,
): PixelationPlan {
  const mode =
    options.mode ??
    (detectedGrid && (!("reliable" in detectedGrid) || detectedGrid.reliable)
      ? PixelationMode.RecoverGrid
      : PixelationMode.Convert);
  if (mode !== PixelationMode.Convert && mode !== PixelationMode.RecoverGrid)
    throw new RangeError("Unknown pixelation mode.");

  if (mode === PixelationMode.RecoverGrid) {
    if (!detectedGrid || ("reliable" in detectedGrid && !detectedGrid.reliable))
      throw new Error(
        "No consistent pixel grid was detected. Turn off Automatic grid and choose cell sizes.",
      );
    const upright = prepareGridSampling(image, detectedGrid);
    const gridForRecover = { ...detectedGrid, rotation: undefined, sampling: undefined };
    const target = { width: detectedGrid.width, height: detectedGrid.height };
    if (detectedGrid.algorithm === PixelationAlgorithm.CustomSize) {
      const prepass = options.prepass ?? OutlinePrepass.None;
      const usesDirectResize =
        prepass === OutlinePrepass.None &&
        (options.blockPicker === false ||
          (Boolean(options.kuwahara) &&
            (method === PixelationMethod.Crisp || method === PixelationMethod.Lanczos)));
      return {
        kind: "resize",
        source: upright,
        working: upright,
        target,
        preferBlockPicker: !usesDirectResize,
        grid: gridForRecover,
      };
    }
    return {
      kind: "grid",
      source: image,
      working: upright,
      target,
      grid: gridForRecover,
    };
  }

  return {
    kind: "resize",
    source: image,
    working: image,
    target: resolveTargetSize(image, options),
    preferBlockPicker: Boolean(options.blockPicker),
  };
}

function wantsGridDetection(options: PixelateOptions): boolean {
  return (
    options.mode === PixelationMode.RecoverGrid ||
    (options.mode === undefined && options.algorithm !== undefined)
  );
}

/** Stage 1-3: unified synchronous pipeline shared by `pixelateImage` and `pixelateImageAsync`. */
function runPipeline(plan: PixelationPlan, options: PixelateOptions, method: PixelationMethod): PixelBuffer {
  const prepass = options.prepass ?? OutlinePrepass.None;
  const guide =
    prepass === OutlinePrepass.PixeloeLines ? (options.lineGuide ?? DEFAULT_LINE_GUIDE) : undefined;
  const alphaMode = options.alphaMode ?? "straight";
  if (alphaMode !== "straight" && alphaMode !== "premultiplied")
    throw new RangeError("alphaMode must be 'straight' or 'premultiplied'");
  const outlineStrength = options.outlineStrength ?? 0;
  if (!Number.isFinite(outlineStrength) || outlineStrength < 0 || outlineStrength > MAX_OUTLINE_STRENGTH)
    throw new RangeError("Outline protection must be between 0 and 100.");

  const ctx: PipelineContext = { plan, options, method, prepass, alphaMode, outlineStrength };

  const stockPixeloe =
    plan.kind === "resize" &&
    runsStockPixeloe(
      {
        prepass,
        colorPicker: options.colorPicker,
        mode: plan.grid ? PixelationMode.RecoverGrid : PixelationMode.Convert,
      },
      plan.grid,
    );

  // Stage 1: Prepass strategy (optional Kuwahara simplification, then optional independent PixelOE prepass).
  let working = plan.working;
  if (plan.kind === "resize" && options.kuwahara) {
    working = kuwaharaPrepass(working, plan.target);
  }
  if (!stockPixeloe && prepass !== OutlinePrepass.None) {
    const cell =
      plan.kind === "grid"
        ? (plan.grid.cellWidth + plan.grid.cellHeight) / 2
        : (working.width / plan.target.width + working.height / plan.target.height) / 2;
    working = applyOutlinePrepass(working, cell, prepass, options.lineGuide);
  }

  // Stage 2: Sampler strategy (end-to-end PixelOE, grid cell picker, or target-size sampler table).
  let sampled: PixelBuffer;
  let needsAlphaSettle = false;
  if (stockPixeloe) {
    sampled = runPixeloe(working, plan.target, guide);
  } else if (plan.kind === "grid") {
    sampled = recoverWithGrid(working, plan.grid, options.colorPicker);
  } else if (plan.preferBlockPicker) {
    const grid =
      !plan.grid || working.width !== plan.working.width || working.height !== plan.working.height
        ? uniformBlocks(working, plan.target)
        : plan.grid;
    sampled = recoverWithGrid(working, grid, options.colorPicker);
  } else {
    sampled = RESIZE_SAMPLERS[method](working, ctx);
    needsAlphaSettle = true;
  }

  // Stage 3: Unified alpha settlement for direct resize samplers.
  if (needsAlphaSettle) {
    sampled = settlePixelAlpha(plan.source, sampled);
  }

  // Stage 4: Postprocess + Quantizer strategy.
  const crispSpeckleDeltaE =
    plan.kind === "resize" &&
    !stockPixeloe &&
    !plan.preferBlockPicker &&
    method === PixelationMethod.Crisp &&
    outlineStrength < 75
      ? 0.22 * (1 - 0.7 * (outlineStrength / 100))
      : 0;
  return finishPixelation(sampled, plan.source, options, crispSpeckleDeltaE);
}

function sizeFromBlock(blockSize: number | PixelationSize, image: PixelBuffer): PixelationSize {
  if (typeof blockSize === "number") {
    assertDimension(blockSize, "blockSize");
    return {
      width: Math.max(1, Math.ceil(image.width / blockSize)),
      height: Math.max(1, Math.ceil(image.height / blockSize)),
    };
  }
  if (!blockSize || typeof blockSize !== "object")
    throw new TypeError("blockSize must be a positive number or size");
  assertDimension(blockSize.width, "blockSize.width");
  assertDimension(blockSize.height, "blockSize.height");
  return {
    width: Math.max(1, Math.ceil(image.width / blockSize.width)),
    height: Math.max(1, Math.ceil(image.height / blockSize.height)),
  };
}

function resolveTargetSize(image: PixelBuffer, options: PixelateOptions): PixelationSize {
  const hasTargetFields = options.targetWidth !== undefined || options.targetHeight !== undefined;
  const hasTargetObject = options.targetSize !== undefined;
  if (hasTargetFields && hasTargetObject)
    throw new RangeError("Use a target size object or targetWidth/targetHeight, not both");
  if (
    (options.targetWidth !== undefined || options.targetHeight !== undefined) &&
    options.blockSize !== undefined
  ) {
    throw new RangeError("Use target dimensions or blockSize, not both");
  }
  if (options.targetSize && options.blockSize !== undefined) {
    throw new RangeError("Use target dimensions or blockSize, not both");
  }

  if (options.blockSize !== undefined) return sizeFromBlock(options.blockSize, image);
  const targetObject = options.targetSize;
  const targetWidth = targetObject?.width ?? options.targetWidth;
  const targetHeight = targetObject?.height ?? options.targetHeight;
  if (targetWidth === undefined && targetHeight === undefined)
    return { width: image.width, height: image.height };
  if (targetWidth !== undefined) assertDimension(targetWidth, "targetWidth");
  if (targetHeight !== undefined) assertDimension(targetHeight, "targetHeight");
  if (targetWidth === undefined) {
    return {
      width: Math.max(1, Math.round((image.width * (targetHeight as number)) / image.height)),
      height: targetHeight as number,
    };
  }
  if (targetHeight === undefined) {
    return {
      width: targetWidth,
      height: Math.max(1, Math.round((image.height * targetWidth) / image.width)),
    };
  }
  return { width: targetWidth, height: targetHeight };
}

function validateMethod(value: PixelationMethod | undefined): PixelationMethod {
  const method = value ?? PixelationMethod.Nearest;
  if (!Object.values(PixelationMethod).includes(method))
    throw new RangeError("Unknown pixelation method.");
  return method;
}

function finishPixelation(
  sampled: PixelBuffer,
  source: PixelBuffer,
  { removeNoise, paletteSnap, preserveDimensions }: PixelateOptions,
  crispSpeckleDeltaE = 0,
): PixelBuffer {
  let result = removeNoise ? smoothPixelation(sampled) : sampled;
  if (paletteSnap) result = snapPalette(result, paletteSnap);
  const dither = paletteSnap?.dither;
  const dithered = dither === PixelationDither.Ordered || dither === PixelationDither.FloydSteinberg;
  if (crispSpeckleDeltaE > 0 && !dithered) {
    result = cleanStraySpeckles(result, crispSpeckleDeltaE);
  }
  if (removeNoise) {
    result = removeOrphanPixels(result, { absorbInterior: !dithered });
  }
  if (preserveDimensions && (result.width !== source.width || result.height !== source.height))
    result = resizeNearest(result, source.width, source.height);
  return result;
}

/**
 * Pixelate an RGBA buffer without touching the source.
 * Uses a 4-stage strategy pipeline: Plan -> Prepass -> Sampler -> Alpha & Postprocess.
 */
export function pixelateImage(image: PixelBuffer, options: PixelateOptions = {}): PixelBuffer {
  assertPixelBuffer(image);
  const method = validateMethod(options.method);
  const grid =
    (options.grid as PixelGridAnalysis | undefined) ??
    (wantsGridDetection(options)
      ? detectWithAlgorithm(image, options.algorithm ?? PixelationAlgorithm.Auto)
      : undefined);
  return runPipeline(buildPlan(image, options, method, grid), options, method);
}

/**
 * Async counterpart of `pixelateImage`: only grid detection runs asynchronously (WASM consensus
 * on a worker), then feeds the identical synchronous 4-stage pipeline.
 */
export async function pixelateImageAsync(
  image: PixelBuffer,
  options: PixelateOptions = {},
): Promise<PixelBuffer> {
  assertPixelBuffer(image);
  const method = validateMethod(options.method);
  const grid =
    (options.grid as PixelGridAnalysis | undefined) ??
    (wantsGridDetection(options)
      ? await detectWithAlgorithmAsync(image, options.algorithm ?? PixelationAlgorithm.Auto)
      : undefined);
  return runPipeline(buildPlan(image, options, method, grid), options, method);
}
