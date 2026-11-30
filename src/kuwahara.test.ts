import { describe, expect, it } from "vitest";

import type { PixelBuffer } from "./base.ts";
import { blockPartition } from "./grid.ts";
import { kuwaharaPrepass } from "./kuwahara.ts";
import { resizeCrisp2Means } from "./resize-crisp.ts";
import { resizeLanczos } from "./resize-lanczos.ts";
import { pixelateImage, pixelateImageAsync } from "./pixelate.ts";
import {
  applyPixelationGrid,
  defaultPixelationSettings,
  pixelationSettingsOptions,
} from "./settings.ts";
import {
  OutlinePrepass,
  PixelationAlgorithm,
  PixelationMethod,
  PixelationMode,
} from "./types.ts";

function makeHatchedPortrait(w: number, h: number): PixelBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const rightSide = x >= w / 2;
      const shade = Math.round(((x + y) / (w + h)) * 18);
      const grain = ((x * 37 + y * 17) % 7) - 3;
      const hatch = !rightSide && ((x + y) % 3 === 0 || (x - y + 300) % 5 === 0) ? -45 : 0;
      const r = (rightSide ? 232 : 168) + shade + grain + hatch;
      const g = (rightSide ? 216 : 148) + shade + grain + hatch;
      const b = (rightSide ? 206 : 162) + shade + grain + hatch;
      data[i] = Math.max(0, Math.min(255, r));
      data[i + 1] = Math.max(0, Math.min(255, g));
      data[i + 2] = Math.max(0, Math.min(255, b));
      data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function makeTransparentCircle(w: number, h: number): PixelBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * 0.35;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= r) {
        data[i] = 240;
        data[i + 1] = 220;
        data[i + 2] = 100;
        data[i + 3] = 255;
      }
    }
  }
  return { width: w, height: h, data };
}

describe("kuwahara prepass and lanczos", () => {
  it("flattens hatching noise while keeping the sharp edge intact", () => {
    const src = makeHatchedPortrait(128, 128);
    const out = kuwaharaPrepass(src, { width: 32, height: 32 });
    expect(out.width).toBe(128);
    expect(out.height).toBe(128);

    // Measure local variance inside the hatched left half: Kuwahara must smooth hatching down.
    const lumaDiff = (img: PixelBuffer) => {
      let sum = 0;
      let count = 0;
      for (let y = 16; y < 112; y++) {
        for (let x = 16; x < 48; x++) {
          const i = (y * img.width + x) * 4;
          const j = (y * img.width + x + 1) * 4;
          sum += Math.abs(img.data[i] - img.data[j]);
          count++;
        }
      }
      return sum / count;
    };
    expect(lumaDiff(out)).toBeLessThan(lumaDiff(src) * 0.35);
  });

  it("keeps transparent sprites free of dark fringes", () => {
    const src = makeTransparentCircle(128, 128);
    const result = pixelateImage(src, {
      mode: PixelationMode.Convert,
      targetWidth: 32,
      targetHeight: 32,
      kuwahara: true,
      method: PixelationMethod.Lanczos,
      prepass: OutlinePrepass.None,
    });
    expect(result.width).toBe(32);
    expect(result.height).toBe(32);
    // Transparent corners stay transparent; opaque pixels stay warm yellow without black bleed.
    expect(result.data[3]).toBe(0);
    for (let i = 0; i < result.data.length; i += 4) {
      if (result.data[i + 3] > 0) {
        expect(result.data[i]).toBeGreaterThan(180);
        expect(result.data[i + 1]).toBeGreaterThan(160);
      }
    }
  });

  it("produces consistent output for Convert and CustomSize with Kuwahara + Lanczos", () => {
    const src = makeHatchedPortrait(128, 128);
    const convert = pixelateImage(src, {
      mode: PixelationMode.Convert,
      targetWidth: 32,
      targetHeight: 32,
      kuwahara: true,
      method: PixelationMethod.Lanczos,
      prepass: OutlinePrepass.None,
    });
    const customGrid = {
      ...blockPartition(src, 32, 32),
      confidence: 1,
      reliable: true,
      algorithm: PixelationAlgorithm.CustomSize,
    };
    const custom = pixelateImage(src, {
      mode: PixelationMode.RecoverGrid,
      grid: customGrid,
      kuwahara: true,
      method: PixelationMethod.Lanczos,
      prepass: OutlinePrepass.None,
    });
    expect(custom.data).toEqual(convert.data);
  });

  it("defaults kuwahara on for Convert and off for real RecoverGrid", () => {
    const size = { width: 200, height: 100 };
    const convert = defaultPixelationSettings(size);
    expect(convert.kuwahara).toBe(true);
    expect(convert.prepass).toBe(OutlinePrepass.None);
    expect(convert.method).toBe(PixelationMethod.Crisp);
    expect(convert.reduceColors).toBe(true);
    expect(convert.maxColors).toBe(18);
    expect(pixelationSettingsOptions(convert).kuwahara).toBe(true);

    const detected = {
      width: 20,
      height: 10,
      cellWidth: 10,
      cellHeight: 10,
      offsetX: 0,
      offsetY: 0,
      confidence: 1,
      reliable: true,
      algorithm: PixelationAlgorithm.Auto,
    };
    const recovered = defaultPixelationSettings(size, detected);
    expect(recovered.kuwahara).toBe(false);
    expect(pixelationSettingsOptions(recovered, size, detected).kuwahara).toBe(false);

    // Switching from Convert to CustomSize preserves kuwahara; switching to Auto grid turns it off.
    const customGrid = { ...detected, algorithm: PixelationAlgorithm.CustomSize };
    expect(applyPixelationGrid(convert, customGrid, size).kuwahara).toBe(true);
    expect(applyPixelationGrid(convert, detected, size).kuwahara).toBe(false);
    expect(applyPixelationGrid(recovered, { ...detected, reliable: false }, size).kuwahara).toBe(
      true,
    );
  });

  it("resizes cleanly with resizeLanczos and never overshoots flat-color bounds", () => {
    const src = makeHatchedPortrait(64, 64);
    const out = resizeLanczos(src, 16, 16, true);
    expect(out.width).toBe(16);
    expect(out.height).toBe(16);

    // Hard black/white step edge: anti-ringing must not overshoot past [20, 200].
    const stepData = new Uint8ClampedArray(64 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const i = (y * 64 + x) * 4;
        const v = x < 32 ? 20 : 200;
        stepData[i] = v;
        stepData[i + 1] = v;
        stepData[i + 2] = v;
        stepData[i + 3] = 255;
      }
    }
    const stepOut = resizeLanczos({ width: 64, height: 64, data: stepData }, 16, 16, true);
    for (let i = 0; i < stepOut.data.length; i += 4) {
      expect(stepOut.data[i]).toBeGreaterThanOrEqual(20);
      expect(stepOut.data[i]).toBeLessThanOrEqual(200);
    }
  });

  it("skips Kuwahara distortion on already-crisp flat pixel art", () => {
    const data = new Uint8ClampedArray(64 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const i = (y * 64 + x) * 4;
        const fg = x >= 16 && x < 48 && y >= 16 && y < 48;
        data[i] = fg ? 220 : 40;
        data[i + 1] = fg ? 160 : 30;
        data[i + 2] = fg ? 120 : 80;
        data[i + 3] = 255;
      }
    }
    const src = { width: 64, height: 64, data };
    const out = kuwaharaPrepass(src, { width: 16, height: 16 });
    expect(out.data).toEqual(src.data);
  });

  it("preserves crisp non-AA edges and micro-highlights in resizeCrisp2Means (C5)", async () => {
    const w = 64;
    const h = 64;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const brightHalf = x >= 32;
        const dot = x >= 13 && x <= 14 && y >= 13 && y <= 14;
        const v = dot ? 245 : brightHalf ? 230 : 25;
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
        data[i + 3] = 255;
      }
    }
    const src: PixelBuffer = { width: w, height: h, data };
    const out = resizeCrisp2Means(src, 16, 16);
    expect(out.width).toBe(16);
    expect(out.height).toBe(16);
    expect(out.data[(3 * 16 + 3) * 4]).toBeGreaterThan(200);
    expect(out.data[(8 * 16 + 7) * 4]).toBeLessThan(40);
    expect(out.data[(8 * 16 + 8) * 4]).toBeGreaterThan(210);

    const syncOut = pixelateImage(src, {
      mode: PixelationMode.Convert,
      targetWidth: 16,
      targetHeight: 16,
      kuwahara: true,
      method: PixelationMethod.Crisp,
      prepass: OutlinePrepass.None,
    });
    const asyncOut = await pixelateImageAsync(src, {
      mode: PixelationMode.Convert,
      targetWidth: 16,
      targetHeight: 16,
      kuwahara: true,
      method: PixelationMethod.Crisp,
      prepass: OutlinePrepass.None,
    });
    expect(asyncOut.data).toEqual(syncOut.data);
  });
});
