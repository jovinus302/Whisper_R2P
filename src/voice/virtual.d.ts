declare module 'virtual:voice-worker-source' {
  /** The bundled Web Worker script (onnxruntime-web + fbank), produced by esbuild.config.mjs. */
  const source: string;
  export default source;
}

/** Set by esbuild (R2P_VOICE_BENCH=1 builds only); undefined under vitest. */
declare const __R2P_VOICE_BENCH__: boolean | undefined;
