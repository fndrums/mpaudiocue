// Waveform peak extraction. Works on arrays of Float32Array channel data.

export const DEFAULT_BUCKETS = 4000;

/**
 * Builds min/max pairs for `buckets` evenly spaced slices of the audio,
 * combining all channels (so stereo shows the loudest side).
 * Returns Float32Array of length buckets*2: [min0, max0, min1, max1, ...]
 */
export function computePeaks(channels, buckets = DEFAULT_BUCKETS) {
  const length = channels.length ? channels[0].length : 0;
  const n = Math.max(1, Math.min(buckets, length || 1));
  const out = new Float32Array(n * 2);
  if (!length) return out;
  const per = length / n;
  for (let b = 0; b < n; b++) {
    const start = Math.floor(b * per);
    const end = Math.max(start + 1, Math.floor((b + 1) * per));
    let mn = 0, mx = 0;
    for (const ch of channels) {
      for (let i = start; i < end; i++) {
        const v = ch[i];
        if (v < mn) mn = v; else if (v > mx) mx = v;
      }
    }
    out[b * 2] = mn;
    out[b * 2 + 1] = mx;
  }
  return out;
}

/**
 * Min/max for an arbitrary sample range split into `columns` — used when zoomed in
 * far enough that the precomputed peaks are too coarse.
 */
export function rangePeaks(channels, startSample, endSample, columns) {
  const out = new Float32Array(columns * 2);
  const length = channels.length ? channels[0].length : 0;
  const span = endSample - startSample;
  if (span <= 0 || !length) return out;
  const per = span / columns;
  for (let col = 0; col < columns; col++) {
    let s = Math.floor(startSample + col * per);
    let e = Math.max(s + 1, Math.floor(startSample + (col + 1) * per));
    s = Math.max(0, s); e = Math.min(length, e);
    let mn = 0, mx = 0;
    for (const ch of channels) {
      for (let i = s; i < e; i++) {
        const v = ch[i];
        if (v < mn) mn = v; else if (v > mx) mx = v;
      }
    }
    out[col * 2] = mn;
    out[col * 2 + 1] = mx;
  }
  return out;
}

/** Resamples a precomputed peak array to `columns` for a [t0,t1] window of a `duration`-second file. */
export function resamplePeaks(peaks, duration, t0, t1, columns) {
  const out = new Float32Array(columns * 2);
  const buckets = peaks.length / 2;
  if (!buckets || !(duration > 0)) return out;
  const bPerSec = buckets / duration;
  for (let col = 0; col < columns; col++) {
    const a = t0 + ((t1 - t0) * col) / columns;
    const b = t0 + ((t1 - t0) * (col + 1)) / columns;
    let s = Math.floor(a * bPerSec), e = Math.max(s + 1, Math.ceil(b * bPerSec));
    s = Math.max(0, s); e = Math.min(buckets, e);
    let mn = 0, mx = 0;
    for (let i = s; i < e; i++) {
      if (peaks[i * 2] < mn) mn = peaks[i * 2];
      if (peaks[i * 2 + 1] > mx) mx = peaks[i * 2 + 1];
    }
    out[col * 2] = mn;
    out[col * 2 + 1] = mx;
  }
  return out;
}
