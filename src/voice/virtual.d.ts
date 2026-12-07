declare module 'virtual:voice-worker-source' {
  /** The bundled Web Worker script (onnxruntime-web + fbank), produced by esbuild.config.mjs. */
  const source: string;
  export default source;
}
