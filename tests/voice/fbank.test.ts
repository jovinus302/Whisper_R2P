import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fbank } from '../../src/voice/fbank';
import { signal, type SignalSpec } from './signals';

interface Vec {
  spec: SignalSpec;
  frames: number;
  data: string;
}
const vectors: Vec[] = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'fbank-vectors.json'), 'utf8'));
// kaldi-native-fbank computes in float32, so a bin whose energy sits more than e^9 below the loudest bin of its frame
// (the stop band of a tone, or the epsilon floor ln(1.2e-7) = -15.9) carries relative rounding noise of ~1e-3 in its log.
// Those bins only get a loose bound; every other bin must agree within 1e-3.
const BELOW_PEAK = 9;

describe('Kaldi fbank parity (kaldi-native-fbank on synthetic signals)', () => {
  for (const v of vectors) {
    it(`${v.spec.name}: max abs diff < 1e-3 per bin (floor-level bins < 1e-2)`, () => {
      const b = Buffer.from(v.data, 'base64');
      const exp = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
      const x = signal(v.spec);
      const raw = fbank(x, false)!;
      const got = fbank(x)!;
      expect(got.frames).toBe(v.frames);
      let max = 0;
      let maxFloor = 0;
      for (let f = 0; f < got.frames; f++) {
        let peak = -Infinity;
        for (let k = 0; k < 80; k++) peak = Math.max(peak, raw.data[f * 80 + k]);
        for (let k = 0; k < 80; k++) {
          const i = f * 80 + k;
          const d = Math.abs(got.data[i] - exp[i]);
          if (raw.data[i] < peak - BELOW_PEAK) maxFloor = Math.max(maxFloor, d);
          else max = Math.max(max, d);
        }
      }
      expect(max).toBeLessThan(1e-3);
      expect(maxFloor).toBeLessThan(1e-2);
    });
  }
  it('returns null for a few samples and counts centred frames (snip_edges = false)', () => {
    expect(fbank(new Float32Array(79))).toBeNull();
    expect(fbank(new Float32Array(80))!.frames).toBe(1);
    expect(fbank(new Float32Array(239))!.frames).toBe(1);
    expect(fbank(new Float32Array(240))!.frames).toBe(2);
  });
});
