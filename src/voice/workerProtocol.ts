export type WorkerRequest =
  | { t: 'init'; id: number; wasm: ArrayBuffer; model: ArrayBuffer }
  | { t: 'embed'; id: number; pcm: Float32Array }
  | { t: 'dispose'; id: number };

export type WorkerResponse =
  | { t: 'ready'; id: number; loadMs: number }
  | { t: 'emb'; id: number; emb: Float32Array; ms: number }
  | { t: 'disposed'; id: number }
  | { t: 'error'; id: number; message: string };
