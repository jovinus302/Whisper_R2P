import type { WorkerRequest, WorkerResponse } from './workerProtocol';

export interface Embedder {
  /** pcm: mono 16 kHz [-1,1]. Resolves to an L2-normalised 192-d vector. The buffer of pcm is transferred (unusable afterwards). */
  embed(pcm: Float32Array): Promise<Float32Array>;
  dispose(): void;
}

export interface WorkerEmbedderStats {
  loadMs: number;
  embedMs: number; // sum of in-worker embed times
  calls: number;
}

type Msg = WorkerRequest extends infer U ? (U extends { id: number } ? Omit<U, 'id'> : never) : never;

/** Runs the ONNX model in a Web Worker created from source text (Blob URL), so the UI thread never computes. */
export class WorkerEmbedder implements Embedder {
  readonly stats: WorkerEmbedderStats = { loadMs: 0, embedMs: 0, calls: 0 };
  private nextId = 1;
  private pending = new Map<number, { resolve: (m: WorkerResponse) => void; reject: (e: Error) => void }>();
  private url: string;
  private worker: Worker;

  private constructor(source: string) {
    this.url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    this.worker = new Worker(this.url);
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.t === 'error') p.reject(new Error(e.data.message));
      else p.resolve(e.data);
    };
    this.worker.onerror = (e) => this.failAll(new Error(e.message || 'worker error'));
  }

  /** Takes ownership of the wasm and model buffers (transferred to the worker). */
  static async create(source: string, wasm: ArrayBuffer, model: ArrayBuffer): Promise<WorkerEmbedder> {
    const w = new WorkerEmbedder(source);
    try {
      const r = await w.call({ t: 'init', wasm, model }, [wasm, model]);
      if (r.t === 'ready') w.stats.loadMs = r.loadMs;
      return w;
    } catch (e) {
      w.dispose();
      throw e;
    }
  }

  private call(msg: Msg, transfer: Transferable[] = []): Promise<WorkerResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id } as WorkerRequest, transfer);
    });
  }

  private failAll(e: Error): void {
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  async embed(pcm: Float32Array): Promise<Float32Array> {
    const r = await this.call({ t: 'embed', pcm }, [pcm.buffer]);
    if (r.t !== 'emb') throw new Error('unexpected worker reply');
    this.stats.embedMs += r.ms;
    this.stats.calls++;
    return r.emb;
  }

  dispose(): void {
    this.failAll(new Error('embedder disposed'));
    this.worker.terminate();
    URL.revokeObjectURL(this.url);
  }
}
