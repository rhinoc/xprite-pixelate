import { describe, expect, test } from "vitest";

import { linearAutocorrelation } from "./fft-autocorr.ts";

function naiveAutocorrelation(signal: Float64Array, maxLag: number): Float64Array {
  const n = signal.length;
  const out = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += signal[i] * signal[i + lag];
    out[lag] = s;
  }
  return out;
}

describe("FFT linear autocorrelation", () => {
  test.each([
    [32, 16],
    [128, 80],
    [513, 300],
    [1024, 600],
    [2048, 768],
  ])("matches naive autocorrelation for length=%i maxLag=%i", (length, maxLag) => {
    const signal = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      signal[i] = Math.sin(i * 0.37) * 10 + Math.cos(i * 1.13) * 4 + ((i * 7) % 13) - 6;
    }
    const expected = naiveAutocorrelation(signal, maxLag);
    const actual = new Float64Array(maxLag + 1);
    linearAutocorrelation(signal, maxLag, actual);
    let maxErr = 0;
    for (let lag = 0; lag <= maxLag; lag++) {
      maxErr = Math.max(maxErr, Math.abs(actual[lag] - expected[lag]));
    }
    expect(maxErr).toBeLessThan(1e-8);
  });
});
