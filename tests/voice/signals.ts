// Synthetic test signals; the same definitions as scripts/voice/make-fbank-vectors.py.
export interface SignalSpec {
  name: string;
  kind: 'sine' | 'chirp' | 'noise' | 'voiced' | 'zero';
  seconds: number;
  amp?: number;
  freq?: number;
  dc?: number;
  f0?: number;
  f1?: number;
  seed?: number;
}
const SR = 16000;

export function xorshift(seed: number, n: number): number[] {
  let s = seed >>> 0;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    s = (s ^ (s << 13)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ (s << 5)) >>> 0;
    out.push((s / 4294967296) * 2 - 1);
  }
  return out;
}

export function signal(spec: SignalSpec): Float32Array {
  const n = Math.round(spec.seconds * SR);
  const x = new Float32Array(n);
  const nz = spec.kind === 'noise' || spec.kind === 'voiced' ? xorshift(spec.seed!, n) : [];
  for (let i = 0; i < n; i++) {
    const u = i / SR;
    switch (spec.kind) {
      case 'sine':
        x[i] = spec.amp! * Math.sin(2 * Math.PI * spec.freq! * u) + (spec.dc ?? 0);
        break;
      case 'chirp':
        x[i] = spec.amp! * Math.sin(2 * Math.PI * (spec.f0! * u + ((spec.f1! - spec.f0!) * u * u) / (2 * spec.seconds)));
        break;
      case 'noise':
        x[i] = spec.amp! * nz[i];
        break;
      case 'voiced': {
        const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * u);
        let h = 0;
        for (let j = 1; j <= 20; j++) h += Math.sin(2 * Math.PI * spec.f0! * j * u) / j;
        x[i] = spec.amp! * (env * h + 0.05 * nz[i]);
        break;
      }
      default:
        x[i] = 0;
    }
  }
  return x;
}
