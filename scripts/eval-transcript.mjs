#!/usr/bin/env node
// Evaluate plugin transcripts against a reference transcript (speaker attribution, completeness, boundary effects, stability).
// Usage:
//   node scripts/eval-transcript.mjs --ref <reference.txt> --hyp <a.md> [--hyp <b.md> ...] [--out report.json]
//        [--segment-seconds 300] [--job <job.json>] [--overlap 8] [--window 20] [--band 90] [--min-run 3] [--show-names]
// --job takes the boundaries (and the drift segments) from the real plan of a stored job (plan.items[k].startSec, k >= 1)
// instead of multiples of --segment-seconds.
// Reference and hypotheses are parsed with the repo's tolerant transcript parser (`[mm:ss] speaker: text`, or `name / mm:ss` header
// blocks followed by text lines). Reference speakers are printed as R1..Rn (descending size) unless --show-names is given.
// Reads local files only; makes no network calls. Prints metrics, never transcript text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadModules() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-eval-'));
  const src = (p) => path.join(repo, 'src', p).replace(/\\/g, '/');
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(entry, [`export * from '${src('transcript/evaluate.ts')}';`, `export { parseTranscriptLines } from '${src('transcript/parse.ts')}';`].join('\n'));
  const outfile = path.join(dir, 'bundle.mjs');
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
  const mods = await import(pathToFileURL(outfile).href);
  fs.rmSync(dir, { recursive: true, force: true });
  return mods;
}

function parseArgs(argv) {
  const o = { hyp: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) o.hyp.push(a);
    else if (a === '--show-names') o.showNames = true;
    else if (a === '--hyp') o.hyp.push(argv[++i]);
    else o[a.slice(2)] = argv[++i];
  }
  return o;
}

const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const readUtts = (mods, f) => mods.parseTranscriptLines(fs.readFileSync(f, 'utf8'));

function printRun(name, r) {
  const L = [];
  L.push(`== ${name} ==`);
  L.push(`chars: ref ${r.refChars}, hyp ${r.hypChars}, matched ${r.matchedChars}`);
  L.push(`speaker accuracy ${pct(r.speakerAccuracy)} (per-speaker mean ${pct(r.macroSpeakerAccuracy)}, per-speaker mean over >=50-char speakers ${pct(r.macroSpeakerAccuracyMin50)}) | merged-label accuracy ${pct(r.mergedSpeakerAccuracy)} | coverage (recall) ${pct(r.coverage)} | precision ${pct(r.precision)}`);
  const m = r.mapping;
  L.push(`mapping: ${Object.entries(m.map).map(([k, v]) => `${k}->${v ?? '-'}`).join(', ')}${m.unmappedHypLabels.length ? ` | unmapped hyp labels: ${m.unmappedHypLabels.join(', ')}` : ''}`);
  L.push('confusion (share of each reference speaker\'s matched chars, by hyp label):');
  for (const [rs, row] of Object.entries(r.confusion)) {
    const tot = Object.values(row).reduce((a, b) => a + b, 0);
    const cells = Object.entries(row).sort((a, b) => b[1] - a[1]).map(([l, c]) => `${l} ${pct(c / tot)}${m.map[rs] === l ? '*' : ''}`);
    L.push(`  ${rs} (${r.refSpeakerChars[rs]} chars, acc ${pct(r.perSpeakerAccuracy[rs])}): ${cells.join(', ')}`);
  }
  for (const s of r.splits) L.push(`  split: ${s.ref} spread over ${s.labels.map((l) => `${l.label} ${pct(l.share)}`).join(', ')}`);
  for (const s of r.merges) L.push(`  merge: label ${s.label} covers ${s.refs.map((l) => `${l.ref} ${pct(l.share)}`).join(', ')}`);
  L.push(`label purity (label: matched chars, share of dominant reference speaker): ${Object.entries(r.labelPurity).sort((a, b) => b[1].chars - a[1].chars).map(([l, x]) => `${l}: ${x.chars}, ${pct(x.purity)} ${x.topRef}`).join(' | ')}; lowest among labels with >=100 chars ${pct(r.minLabelPurity)}`);
  const o = r.omissions;
  const c = (x) => `${x.omitted}/${x.total} (${pct(x.share)})`;
  L.push(`omitted (<${o.threshold * 100}% matched) sentences: all ${c(o.all)}, short ${c(o.short)}, long ${c(o.long)}; whole utterances ${c(o.utterances)}`);
  if (r.boundary) {
    const b = r.boundary;
    L.push(`boundaries ${b.boundaries.join(', ')} s (+-${b.windowSec}s): accuracy ${pct(b.boundary.speakerAccuracy)} vs interior ${pct(b.interior.speakerAccuracy)}; coverage ${pct(b.boundary.coverage)} (${b.boundary.refChars} chars) vs interior ${pct(b.interior.coverage)}`);
    for (const p of b.perBoundary) L.push(`  at ${p.at}s: before-window coverage ${pct(p.before.coverage)} acc ${pct(p.before.speakerAccuracy)} (${p.before.refChars} chars); after-window coverage ${pct(p.after.coverage)} acc ${pct(p.after.speakerAccuracy)} (${p.after.refChars} chars)`);
  }
  if (r.drift) {
    L.push(`label drift: segments with permuted mapping ${r.drift.permutedSegments}, with a new label for an existing person ${r.drift.newLabelSegments}`);
    for (const s of r.drift.segments) {
      for (const p of s.permuted) L.push(`  seg ${s.segment}: ${p.ref} is ${p.segmentLabel} here, ${p.globalLabel ?? '-'} globally`);
      for (const p of s.newLabelForExisting) L.push(`  seg ${s.segment}: new label ${p.label} for ${p.ref} (was ${p.earlierLabel})`);
    }
  }
  return L.join('\n');
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.ref || o.hyp.length === 0) {
    console.error('usage: node scripts/eval-transcript.mjs --ref <reference.txt> --hyp <a.md> [--hyp <b.md> ...] [--out report.json] [--segment-seconds 300] [--job job.json] [--overlap 8] [--window 20] [--band 90] [--min-run 3] [--show-names]');
    process.exit(2);
  }
  const mods = await loadModules();
  const opts = {
    segmentSeconds: o['segment-seconds'] ? Number(o['segment-seconds']) : undefined,
    boundaries: o.job ? JSON.parse(fs.readFileSync(path.resolve(o.job), 'utf8')).plan.items.filter((it) => it.index >= 1).map((it) => it.startSec) : undefined,
    boundaryWindowSec: o.window ? Number(o.window) : undefined,
    bandSec: o.band ? Number(o.band) : undefined,
    minRun: o['min-run'] ? Number(o['min-run']) : undefined,
    showNames: !!o.showNames,
  };
  const ref = readUtts(mods, path.resolve(o.ref));
  const hyps = o.hyp.map((f) => readUtts(mods, path.resolve(f)));
  const res = mods.evaluateRuns(ref, hyps, opts);
  const names = o.hyp.map((f, k) => `run ${k + 1}`);
  const lines = [`reference: ${ref.length} utterances; segment ${opts.segmentSeconds ?? '-'}s${opts.boundaries ? ` (boundaries from job: ${opts.boundaries.map((b) => b.toFixed(1)).join(', ')})` : ''} overlap ${o.overlap ?? '-'}s (the overlap is informational; boundaries are at multiples of the segment length)`];
  res.runs.forEach((r, k) => lines.push('', printRun(names[k], r)));
  if (res.runs.length > 1) {
    lines.push('', '== stability across runs ==');
    for (const [k, s] of Object.entries(res.stability)) {
      const f = k.includes('Segments') ? (x) => x.toFixed(2) : pct;
      lines.push(`${k}: mean ${f(s.mean)}, min ${f(s.min)}, max ${f(s.max)}, sd ${k.includes('Segments') ? s.stddev.toFixed(2) : (s.stddev * 100).toFixed(2) + 'pp'}`);
    }
    for (const p of res.pairs) lines.push(`runs ${p.a + 1}/${p.b + 1}: common chars ${p.commonChars}, speaker agreement (mapped) ${pct(p.mappedAgreement)}, raw label agreement ${pct(p.rawLabelAgreement)}`);
  }
  console.log(lines.join('\n'));
  if (o.out) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(path.resolve(o.out), JSON.stringify({ options: opts, overlapSeconds: o.overlap ? Number(o.overlap) : null, ...res }, null, 1), 'utf8');
    console.log(`\nwrote ${path.resolve(o.out)}`);
  }
}

main().catch((e) => {
  console.error('FAILED:', e?.message ?? e);
  process.exit(1);
});
