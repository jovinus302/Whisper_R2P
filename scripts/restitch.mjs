#!/usr/bin/env node
// Re-stitches the stored per-segment results of a job with the current stitcher (offline, no gateway calls).
// Usage: node scripts/restitch.mjs <job.json | jobDir> <out.md>
//   <jobDir> may be an e2e outDir (<outDir>/job/jobs/<fingerprint>.json), its job folder, or the jobs folder; it must hold one job.
// Writes the transcript as `[hh:mm:ss] speaker: text` lines, the same format as scripts/e2e-transcribe.mjs. Prints counts only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadModules() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-restitch-'));
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(entry, `export { stitchTranscript } from '${path.join(repo, 'src', 'transcript', 'stitch.ts').replace(/\\/g, '/')}';`);
  const outfile = path.join(dir, 'bundle.mjs');
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
  const mods = await import(pathToFileURL(outfile).href);
  fs.rmSync(dir, { recursive: true, force: true });
  return mods;
}

function findJobFile(p) {
  if (fs.statSync(p).isFile()) return p;
  for (const d of [p, path.join(p, 'jobs'), path.join(p, 'job', 'jobs')]) {
    if (!fs.existsSync(d)) continue;
    const f = fs.readdirSync(d).filter((x) => x.endsWith('.json') && x !== 'processed.json');
    if (f.length === 1) return path.join(d, f[0]);
  }
  throw new Error(`no single job json found under ${p}`);
}

const hms = (s) => {
  s = Math.max(0, Math.floor(s));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};

async function main() {
  const [src, out] = process.argv.slice(2);
  if (!src || !out) {
    console.error('usage: node scripts/restitch.mjs <job.json | jobDir> <out.md>');
    process.exit(2);
  }
  const job = JSON.parse(fs.readFileSync(findJobFile(path.resolve(src)), 'utf8'));
  const parts = job.segments.filter((s) => s.status === 'done' && s.result).map((s) => s.result);
  const items = job.plan.items;
  const durationSec = items[items.length - 1].endSec;
  const { stitchTranscript } = await loadModules();
  const t = stitchTranscript(parts, job.plan, durationSec);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(
    path.resolve(out),
    t.utterances.map((u) => (u.speaker ? `[${hms(u.startSec)}] ${u.speaker}: ${u.text}` : `[${hms(u.startSec)}] ${u.text}`)).join('\n') + '\n',
    'utf8',
  );
  console.log(`segments ${parts.length}/${items.length}, utterances ${t.utterances.length}, gaps ${t.gaps.length}; wrote ${path.resolve(out)}`);
}

main().catch((e) => {
  console.error('FAILED:', e?.message ?? e);
  process.exit(1);
});
