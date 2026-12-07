import { fbank } from './fbank';

/** The slice of onnxruntime-web the embedder needs (lets the Node spike and the worker share one implementation). */
export interface OrtLike {
  env: { wasm: { numThreads?: number; wasmBinary?: ArrayBuffer | Uint8Array; proxy?: boolean; wasmPaths?: unknown } };
  InferenceSession: {
    create(
      model: Uint8Array,
      opts?: Record<string, unknown>,
    ): Promise<{
      inputNames: readonly string[];
      outputNames: readonly string[];
      run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>;
      release?(): Promise<void>;
    }>;
  };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
}

export interface EmbedCore {
  /** pcm: mono 16 kHz in [-1, 1]; returns the L2-normalised 192-d speaker embedding. */
  embed(pcm: Float32Array): Promise<Float32Array>;
  dispose(): Promise<void>;
}

export const EMBEDDING_DIM = 192;

/** One WASM thread, SIMD, no proxy worker; model and WASM come as bytes (no fetch, no file access). */
export async function createEmbedCore(ort: OrtLike, model: Uint8Array, wasm: Uint8Array | ArrayBuffer): Promise<EmbedCore> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmBinary = wasm;
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  const input = session.inputNames[0];
  const output = session.outputNames[0];
  return {
    async embed(pcm) {
      const f = fbank(pcm);
      if (!f) throw new Error('audio shorter than one frame');
      const res = await session.run({ [input]: new ort.Tensor('float32', f.data, [1, f.frames, 80]) });
      const raw = res[output].data;
      const out = new Float32Array(raw.length);
      let n = 0;
      for (let i = 0; i < raw.length; i++) {
        out[i] = raw[i];
        n += raw[i] * raw[i];
      }
      n = Math.sqrt(n) || 1;
      for (let i = 0; i < out.length; i++) out[i] /= n;
      return out;
    },
    async dispose() {
      await session.release?.();
    },
  };
}
