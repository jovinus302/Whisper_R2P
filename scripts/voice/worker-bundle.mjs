// Bundles src/voice/worker.ts (onnxruntime-web + fbank) as one classic-script IIFE string.
// Used by esbuild.config.mjs (inlined into main.js as 'virtual:voice-worker-source') and by the spike scripts.
// The onnxruntime-web bundle build embeds its glue (no dynamic import) but reads import.meta.url, which an IIFE lacks,
// so it is defined to a placeholder; the worker never loads anything by URL (WASM and model arrive as bytes).
import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function buildVoiceWorker(minify = true) {
  const r = await esbuild.build({
    entryPoints: [path.join(repo, 'src/voice/worker.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify,
    write: false,
    logLevel: 'warning',
    define: { 'import.meta.url': JSON.stringify('https://r2p.invalid/voice-worker.js') },
  });
  return r.outputFiles[0].text;
}
