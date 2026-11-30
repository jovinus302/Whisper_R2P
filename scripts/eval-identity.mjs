#!/usr/bin/env node
// Speaker reconciliation experiment on a stored job: groups the per-segment speakers by voice with one extra request
// (short audio clips), relabels the stored parts, re-stitches and writes the transcript as `[hh:mm:ss] speaker: text`.
// Usage: node scripts/eval-identity.mjs <audio.m4a> <jobDir|job.json> <out.md> [--model m] [--clip-sec 8] [--max-clips 2] [--max-units 24] [--min-unit-chars 30]
// Gateway: ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY from the repo's .env (wins over the environment; never printed).
// Prints only unit ids, labels, durations and groups, never transcript text. Also writes <out.md>.groups.json (ids/labels/groups only).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchHttpClient, loadEnv } from './live-transcribe.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadModules() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-identity-'));
  const src = (p) => path.join(repo, 'src', p).replace(/\\/g, '/');
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(
    entry,
    [
      `export * from '${src('gateway/index.ts')}';`,
      `export * from '${src('transcript/index.ts')}';`,
      `export { inspectAudio } from '${src('audio/index.ts')}';`,
      `export { DEFAULT_SETTINGS } from '${src('types.ts')}';`,
    ].join('\n'),
  );
  const outfile = path.join(dir, 'bundle.mjs');
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
  const mods = await import(pathToFileURL(outfile).href);
  fs.rmSync(dir, { recursive: true, force: true });
  return mods;
}

/** BlobLike over a file; reads only the requested ranges. */
class FileBlob {
  constructor(file, start = 0, end, total) {
    this.file = file;
    this.total = total ?? fs.statSync(file).size;
    this.start = start;
    this.end = end ?? this.total;
    this.size = this.end - this.start;
  }
  slice(s = 0, e = this.size) {
    const a = this.start + Math.max(0, Math.min(s, this.size));
    const b = this.start + Math.max(0, Math.min(e, this.size));
    return new FileBlob(this.file, a, Math.max(a, b), this.total);
  }
  async arrayBuffer() {
    const out = Buffer.alloc(this.size);
    const fd = fs.openSync(this.file, 'r');
    try {
      let got = 0;
      while (got < this.size) {
        const n = fs.readSync(fd, out, got, this.size - got, this.start + got);
        if (n <= 0) break;
        got += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  }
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
  const pos = [];
  const o = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i];
    else pos.push(argv[i]);
  }
  if (pos.length !== 3) {
    console.error('usage: node scripts/eval-identity.mjs <audio.m4a> <jobDir|job.json> <out.md> [--model m] [--clip-sec n] [--max-clips n] [--max-units n] [--min-unit-chars n]');
    process.exit(2);
  }
  const [audioPath, jobPath, out] = pos.map((p) => path.resolve(p));
  const env = loadEnv();
  if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_API_KEY) {
    console.error('Missing ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY (.env)');
    process.exit(2);
  }
  const mods = await loadModules();
  const job = JSON.parse(fs.readFileSync(findJobFile(jobPath), 'utf8'));
  const parts = job.segments.filter((s) => s.status === 'done' && s.result).map((s) => s.result);
  const items = job.plan.items;
  const durationSec = items[items.length - 1].endSec;
  const model = o.model ?? mods.DEFAULT_SETTINGS.transcribe.model;
  const llm = mods.createLlmClient(fetchHttpClient(), { baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY });
  const stat = fs.statSync(audioPath);
  const source = { blob: new FileBlob(audioPath), name: 'audio', lastModified: stat.mtimeMs };
  const info = await mods.inspectAudio(source);
  const copts = {};
  if (o['clip-sec']) copts.clipSec = Number(o['clip-sec']);
  if (o['max-clips']) copts.maxClips = Number(o['max-clips']);
  if (o['max-units']) copts.maxUnits = Number(o['max-units']);
  if (o['min-unit-chars']) copts.minUnitChars = Number(o['min-unit-chars']);

  let r;
  try {
    r = await mods.reconcileSpeakers(llm, source, info, job.plan, parts, model, copts);
  } catch (e) {
    let msg = String(e?.userMessage ? `${e.message} | ${e.userMessage}` : e?.message ?? e);
    for (const k of [process.env.ANTHROPIC_API_KEY, env.ANTHROPIC_API_KEY]) if (k) msg = msg.split(k).join('***');
    console.error('RECONCILE FAILED:', msg.slice(0, 400));
    process.exit(1);
  }
  const clipCount = r.units.reduce((n, u) => n + u.clips.length, 0);
  console.log(`units ${r.units.length}, clips ${clipCount}, latency ${(r.latencyMs / 1000).toFixed(1)}s, tokens ${r.usage ? `${r.usage.promptTokens}/${r.usage.completionTokens}` : 'n/a'}`);
  for (const u of r.units) console.log(`  ${u.id} seg${u.segment + 1} ${u.label} chars ${u.chars} clips ${u.clips.map((c) => `${hms(c.startSec)}+${(c.endSec - c.startSec).toFixed(0)}s`).join(',')}`);
  console.log('groups: ' + r.groups.map((g) => `{${g.units.join(',')}${g.confident ? '' : '?'}}`).join(' '));
  console.log('relabel: ' + (r.map.length ? r.map.map((m) => `seg${m.segment + 1} ${m.from}->${m.to}`).join('; ') : 'none'));

  const t = mods.stitchTranscript(r.parts, job.plan, durationSec);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, t.utterances.map((u) => (u.speaker ? `[${hms(u.startSec)}] ${u.speaker}: ${u.text}` : `[${hms(u.startSec)}] ${u.text}`)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(
    out + '.groups.json',
    JSON.stringify({ model, latencyMs: r.latencyMs, usage: r.usage, units: r.units.map(({ id, segment, label, chars, clips }) => ({ id, segment, label, chars, clips })), groups: r.groups, map: r.map }, null, 1),
    'utf8',
  );
  const speakers = new Set(t.utterances.map((u) => u.speaker).filter(Boolean));
  console.log(`utterances ${t.utterances.length}, labels ${speakers.size}; wrote ${out}`);
}

main().catch((e) => {
  console.error('FAILED:', String(e?.message ?? e).slice(0, 400));
  process.exit(1);
});
