import esbuild from 'esbuild';
import { builtinModules } from 'node:module';
import { buildVoiceWorker } from './scripts/voice/worker-bundle.mjs';

const production = process.argv[2] === 'production';

// The voice worker is bundled on its own and inlined into main.js as a string module; it only runs inside a Web Worker
// created from a Blob URL while the speaker-matching stage runs (nothing is loaded at plugin start).
const voiceWorkerPlugin = {
  name: 'voice-worker-source',
  setup(build) {
    build.onResolve({ filter: /^virtual:voice-worker-source$/ }, (a) => ({ path: a.path, namespace: 'voice-worker' }));
    build.onLoad({ filter: /.*/, namespace: 'voice-worker' }, async () => ({
      contents: `export default ${JSON.stringify(await buildVoiceWorker(production))};`,
      loader: 'js',
      watchFiles: ['src/voice/worker.ts', 'src/voice/embedCore.ts', 'src/voice/fbank.ts', 'src/voice/workerProtocol.ts'].map((f) => new URL(f, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    }));
  },
};

const context = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  plugins: [voiceWorkerPlugin],
  external: [
    'obsidian',
    'electron',
    '@codemirror/*',
    '@lezer/*',
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
  ],
  format: 'cjs',
  target: 'es2020',
  logLevel: 'info',
  sourcemap: production ? false : 'inline',
  treeShaking: true,
  define: { __R2P_VOICE_BENCH__: process.env.R2P_VOICE_BENCH === '1' ? 'true' : 'false' },
  minify: production,
  outfile: 'main.js',
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
