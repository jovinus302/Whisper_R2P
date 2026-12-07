#!/usr/bin/env node
// Node spike of the voice-embedding runtime: embeds PCM clips through the TypeScript path (fbank.ts + onnxruntime-web WASM,
// one thread, model and WASM from bytes) and writes the embeddings (numbers only) for comparison with sherpa-onnx.
// Usage: node scripts/voice-spike.mjs <model.onnx> <ort-wasm> <clips.json> <clips.f32> <out.json>
//   clips.json: [{off, n, ...}] sample offsets/lengths into clips.f32 (raw little-endian float32 mono 16 kHz in [-1,1]).
// Prints timing only. Input audio is expected to be synthetic.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [model, wasm, clipsJson, clipsF32, out] = process.argv.slice(2);
if (!out) {
  console.error('usage: node scripts/voice-spike.mjs <model.onnx> <ort-wasm> <clips.json> <clips.f32> <out.json>');
  process.exit(2);
}
const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-voice-'));
const outfile = path.join(dir, 'spike.mjs');
const src = (p) => path.join(repo, 'src', p).replace(/\\/g, '/');
fs.writeFileSync(
  path.join(dir, 'entry.ts'),
  `import * as ort from 'onnxruntime-web/wasm';\nexport { createEmbedCore } from '${src('voice/embedCore.ts')}';\nexport { ort };\n`,
);
await esbuild.build({
  entryPoints: [path.join(dir, 'entry.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
  nodePaths: [path.join(repo, 'node_modules')],
  logLevel: 'error',
});
const { createEmbedCore, ort } = await import(pathToFileURL(outfile).href);
const clips = JSON.parse(fs.readFileSync(clipsJson, 'utf8'));
const buf = fs.readFileSync(clipsF32);
const all = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
const t0 = performance.now();
const core = await createEmbedCore(ort, new Uint8Array(fs.readFileSync(model)), new Uint8Array(fs.readFileSync(wasm)));
const loadMs = performance.now() - t0;
const embs = [];
let seconds = 0;
const t1 = performance.now();
for (const c of clips) {
  const x = all.slice(c.off, c.off + c.n);
  embs.push(Array.from(await core.embed(x)));
  seconds += c.n / 16000;
}
const ms = performance.now() - t1;
await core.dispose();
fs.writeFileSync(out, JSON.stringify(embs));
fs.rmSync(dir, { recursive: true, force: true });
console.log(`clips ${clips.length} audio ${seconds.toFixed(1)} s, load ${loadMs.toFixed(0)} ms, embed ${ms.toFixed(0)} ms (${((ms / seconds)).toFixed(1)} ms per audio second)`);
