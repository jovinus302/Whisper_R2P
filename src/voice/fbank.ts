// Kaldi-compatible log-mel filterbank (the algorithm of Kaldi `compute-fbank-feats` as implemented by kaldi-native-fbank):
// 16 kHz, 25 ms frames / 10 ms shift, edge frames centred with mirrored samples (snip_edges = false, as sherpa-onnx's
// speaker front end sets it), DC removal, pre-emphasis 0.97, Povey window, 512-point power spectrum,
// 80 mel bins from 20 Hz to Nyquist - 400 Hz (7600), natural log with an epsilon floor, no dither. Then global-mean normalisation
// (subtract each bin's mean over the frames), as the 3D-Speaker CAM++ model metadata requires.
// Attribution: the algorithm follows Kaldi (Apache-2.0) and kaldi-native-fbank (Apache-2.0).

export const FBANK = {
  sampleRate: 16000,
  frameLength: 400,
  frameShift: 160,
  fftSize: 512,
  numBins: 80,
  lowFreq: 20,
  highFreq: 7600, // Nyquist - 400 (sherpa-onnx speaker-embedding front end)
  preemph: 0.97,
  epsilon: 1.1920928955078125e-7, // float32 epsilon, Kaldi's floor before the log
} as const;

const mel = (f: number): number => 1127.0 * Math.log(1.0 + f / 700.0);

let tables: { window: Float64Array; banks: { start: number; w: Float64Array }[]; cos: Float64Array; sin: Float64Array; rev: Uint16Array } | null = null;

function getTables() {
  if (tables) return tables;
  const { frameLength: N, fftSize, numBins, sampleRate, lowFreq } = FBANK;
  const window = new Float64Array(N);
  for (let i = 0; i < N; i++) window[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)), 0.85);
  const nyq = FBANK.highFreq;
  const melLow = mel(lowFreq);
  const melHigh = mel(nyq);
  const delta = (melHigh - melLow) / (numBins + 1);
  const binWidth = sampleRate / fftSize;
  const nFft = fftSize / 2;
  const banks: { start: number; w: Float64Array }[] = [];
  for (let b = 0; b < numBins; b++) {
    const left = melLow + b * delta;
    const center = melLow + (b + 1) * delta;
    const right = melLow + (b + 2) * delta;
    const w = new Float64Array(nFft);
    let first = -1;
    let last = -1;
    for (let i = 0; i < nFft; i++) {
      const m = mel(binWidth * i);
      if (m > left && m < right) {
        w[i] = m <= center ? (m - left) / (center - left) : (right - m) / (right - center);
        if (first < 0) first = i;
        last = i;
      }
    }
    banks.push({ start: first < 0 ? 0 : first, w: first < 0 ? new Float64Array(0) : w.slice(first, last + 1) });
  }
  const cos = new Float64Array(fftSize / 2);
  const sin = new Float64Array(fftSize / 2);
  for (let k = 0; k < fftSize / 2; k++) {
    cos[k] = Math.cos((2 * Math.PI * k) / fftSize);
    sin[k] = -Math.sin((2 * Math.PI * k) / fftSize);
  }
  const bits = Math.log2(fftSize);
  const rev = new Uint16Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    rev[i] = r;
  }
  tables = { window, banks, cos, sin, rev };
  return tables;
}

/** In-place radix-2 complex FFT of size FBANK.fftSize. */
function fft(re: Float64Array, im: Float64Array, t: NonNullable<typeof tables>): void {
  const n = re.length;
  for (let i = 0; i < n; i++) {
    const j = t.rev[i];
    if (j > i) {
      const a = re[i];
      re[i] = re[j];
      re[j] = a;
      const b = im[i];
      im[i] = im[j];
      im[j] = b;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = t.cos[k * step];
        const wi = t.sin[k * step];
        const i = start + k;
        const j = i + half;
        const tr = re[j] * wr - im[j] * wi;
        const ti = re[j] * wi + im[j] * wr;
        re[j] = re[i] - tr;
        im[j] = im[i] - ti;
        re[i] += tr;
        im[i] += ti;
      }
    }
  }
}

export interface FbankResult {
  /** frames x 80, row-major */
  data: Float32Array;
  frames: number;
}

/** pcm: mono 16 kHz samples in [-1, 1]. Returns null when too short for one frame (< 80 samples). */
export function fbank(pcm: Float32Array, globalMean = true): FbankResult | null {
  const { frameLength: N, frameShift, fftSize, numBins, preemph, epsilon } = FBANK;
  if (pcm.length < frameShift / 2) return null;
  const frames = Math.floor((pcm.length + frameShift / 2) / frameShift);
  const t = getTables();
  const out = new Float32Array(frames * numBins);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const buf = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    const start = f * frameShift + frameShift / 2 - N / 2; // may be negative: mirrored below
    let mean = 0;
    for (let i = 0; i < N; i++) {
      let idx = start + i;
      while (idx < 0 || idx >= pcm.length) idx = idx < 0 ? -idx - 1 : 2 * pcm.length - 1 - idx;
      buf[i] = pcm[idx];
      mean += buf[i];
    }
    mean /= N;
    for (let i = 0; i < N; i++) buf[i] -= mean;
    for (let i = N - 1; i > 0; i--) buf[i] -= preemph * buf[i - 1];
    buf[0] -= preemph * buf[0];
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < N; i++) re[i] = buf[i] * t.window[i];
    fft(re, im, t);
    for (let b = 0; b < numBins; b++) {
      const { start, w } = t.banks[b];
      let e = 0;
      for (let k = 0; k < w.length; k++) {
        const i = start + k;
        e += w[k] * (re[i] * re[i] + im[i] * im[i]);
      }
      out[f * numBins + b] = Math.log(Math.max(e, epsilon));
    }
  }
  if (globalMean) {
    for (let b = 0; b < numBins; b++) {
      let m = 0;
      for (let f = 0; f < frames; f++) m += out[f * numBins + b];
      m /= frames;
      for (let f = 0; f < frames; f++) out[f * numBins + b] -= m;
    }
  }
  return { data: out, frames };
}
