import { describe, expect, it } from 'vitest';
import { createEmbedCore, type OrtLike } from '../../src/voice/embedCore';
import { signal } from './signals';

function fakeOrt(seen: { dims?: number[]; frames?: number }): OrtLike {
  class Tensor {
    constructor(
      public type: string,
      public data: Float32Array,
      public dims: number[],
    ) {}
  }
  return {
    env: { wasm: {} },
    Tensor: Tensor as unknown as OrtLike['Tensor'],
    InferenceSession: {
      async create() {
        return {
          inputNames: ['x'],
          outputNames: ['embedding'],
          async run(feeds: Record<string, unknown>) {
            const t = feeds.x as { dims: number[] };
            seen.dims = t.dims;
            return { embedding: { data: Float32Array.from({ length: 192 }, (_, i) => (i % 7) - 3) } };
          },
        };
      },
    },
  };
}

describe('createEmbedCore', () => {
  it('configures one thread without proxy, feeds [1, frames, 80] and returns a unit vector', async () => {
    const seen: { dims?: number[] } = {};
    const ort = fakeOrt(seen);
    const wasm = new Uint8Array([1, 2, 3]);
    const core = await createEmbedCore(ort, new Uint8Array([0]), wasm);
    expect(ort.env.wasm.numThreads).toBe(1);
    expect(ort.env.wasm.proxy).toBe(false);
    expect(ort.env.wasm.wasmBinary).toBe(wasm);
    const e = await core.embed(signal({ name: 'x', kind: 'noise', seed: 1, amp: 0.1, seconds: 2 }));
    expect(seen.dims).toEqual([1, 200, 80]);
    expect(e.length).toBe(192);
    expect(Math.hypot(...e)).toBeCloseTo(1, 6);
    await expect(core.embed(new Float32Array(10))).rejects.toThrow(/shorter/);
  });
});
