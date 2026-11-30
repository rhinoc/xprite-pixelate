/**
 * 1D Radix-2 Cooley-Tukey FFT autocorrelation for real signals.
 *
 * Computes the unnormalized linear autocorrelation R[lag] = sum_{i=0}^{n-1-lag} x[i] * x[i+lag]
 * for lag = 0..maxLag in O(N log N) time where N = nextPow2(n + maxLag), matching the naive
 * O(n * maxLag) inner product to floating-point precision (~1e-12).
 */

interface FftPlan {
  size: number;
  bitrev: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
  re: Float64Array;
  im: Float64Array;
}

const plans = new Map<number, FftPlan>();

function getPlan(size: number): FftPlan {
  let plan = plans.get(size);
  if (plan) return plan;
  const bits = Math.round(Math.log2(size));
  const bitrev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitrev[i] = r;
  }
  const half = size >> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  const step = (-2 * Math.PI) / size;
  for (let k = 0; k < half; k++) {
    const angle = k * step;
    cos[k] = Math.cos(angle);
    sin[k] = Math.sin(angle);
  }
  plan = {
    size,
    bitrev,
    cos,
    sin,
    re: new Float64Array(size),
    im: new Float64Array(size),
  };
  plans.set(size, plan);
  return plan;
}

function fftInPlace(plan: FftPlan, inverse: boolean): void {
  const { size, bitrev, cos, sin, re, im } = plan;
  for (let i = 0; i < size; i++) {
    const j = bitrev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const sign = inverse ? -1 : 1;
  for (let len = 2; len <= size; len <<= 1) {
    const half = len >> 1;
    const stride = size / len;
    for (let start = 0; start < size; start += len) {
      for (let k = 0, tw = 0; k < half; k++, tw += stride) {
        const wr = cos[tw];
        const wi = sign * sin[tw];
        const u = start + k;
        const v = u + half;
        const vr = re[v] * wr - im[v] * wi;
        const vi = re[v] * wi + im[v] * wr;
        re[v] = re[u] - vr;
        im[v] = im[u] - vi;
        re[u] += vr;
        im[u] += vi;
      }
    }
  }
  if (inverse) {
    const inv = 1 / size;
    for (let i = 0; i < size; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

/**
 * Computes linear autocorrelation `out[lag] = sum_{i=0}^{n-1-lag} signal[i] * signal[i+lag]`
 * for `0 <= lag <= maxLag`. Uses direct summation for small inputs where FFT overhead exceeds it.
 */
export function linearAutocorrelation(
  signal: Float64Array,
  maxLag: number,
  out: Float64Array,
): void {
  const n = signal.length;
  if (n * (maxLag + 1) <= 8192) {
    for (let lag = 0; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = 0, end = n - lag; i < end; i++) s += signal[i] * signal[i + lag];
      out[lag] = s;
    }
    return;
  }
  let size = 1;
  const needed = n + maxLag;
  while (size < needed) size <<= 1;
  const plan = getPlan(size);
  const { re, im } = plan;
  re.set(signal);
  re.fill(0, n);
  im.fill(0);
  fftInPlace(plan, false);
  for (let i = 0; i < size; i++) {
    re[i] = re[i] * re[i] + im[i] * im[i];
    im[i] = 0;
  }
  fftInPlace(plan, true);
  for (let lag = 0; lag <= maxLag; lag++) out[lag] = re[lag];
}
