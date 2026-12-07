// Web Worker entry (bundled separately by esbuild and inlined into main.js as a string, see esbuild.config.mjs).
// Loads onnxruntime-web (WASM, SIMD, one thread) from bytes and answers embed requests. Nothing runs at plugin load:
// the worker only exists while the speaker-matching stage runs.
import * as ort from 'onnxruntime-web/wasm';
import { createEmbedCore, type EmbedCore, type OrtLike } from './embedCore';
import type { WorkerRequest, WorkerResponse } from './workerProtocol';

const ctx = self as unknown as {
  postMessage(m: WorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
};
let core: EmbedCore | null = null;

ctx.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.t === 'init') {
      const t0 = performance.now();
      core = await createEmbedCore(ort as unknown as OrtLike, new Uint8Array(m.model), new Uint8Array(m.wasm));
      ctx.postMessage({ t: 'ready', id: m.id, loadMs: performance.now() - t0 });
    } else if (m.t === 'embed') {
      if (!core) throw new Error('worker not initialised');
      const t0 = performance.now();
      const emb = await core.embed(m.pcm);
      ctx.postMessage({ t: 'emb', id: m.id, emb, ms: performance.now() - t0 }, [emb.buffer]);
    } else if (m.t === 'dispose') {
      await core?.dispose();
      core = null;
      ctx.postMessage({ t: 'disposed', id: m.id });
    }
  } catch (err) {
    ctx.postMessage({ t: 'error', id: m.id, message: err instanceof Error ? err.message : String(err) });
  }
};
