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
// ln(float32 epsilon) = -15.94: bins whose raw log energy sits within ~3 nats of this floor (a pure tone after
// pre-emphasis has such bins) are dominated by float32 rounding inside kaldi-native-fbank, so they only get a loose bound.
const FLOOR = Math.log(1.1920928955078125e-7) + 3;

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
      for (let i = 0; i < exp.length; i++) {
        const d = Math.abs(got.data[i] - exp[i]);
        if (raw.data[i] < FLOOR) maxFloor = Math.max(maxFloor, d);
        else max = Math.max(max, d);
      }
      expect(max).toBeLessThan(1e-3);
      expect(maxFloor).toBeLessThan(1e-2);
    });
  }
  it('returns null below one frame and counts frames with snip-edges', () => {
    expect(fbank(new Float32Array(399))).toBeNull();
    expect(fbank(new Float32Array(400))!.frames).toBe(1);
    expect(fbank(new Float32Array(559))!.frames).toBe(1);
    expect(fbank(new Float32Array(560))!.frames).toBe(2);
  });
});
