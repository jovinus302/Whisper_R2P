#!/usr/bin/env node
// End-to-end live check of the transcription path: audio -> segments -> gateway -> speaker-labelled transcript.
// Usage:
//   node scripts/live-transcribe.mjs <file.aac | seg1.aac seg2.aac ...> --out <path>
//        [--model gemini/gemini-3.5-flash] [--segment-seconds 360] [--overlap 3] [--lead 3]
//        [--glossary a,b,c] [--attendees x,y] [--no-continuity] [--tail 6] [--temperature 0.2] [--print]
// Input: one raw ADTS .aac file (split here on frame boundaries, roughly --segment-seconds each with --overlap seconds of lead),
//        or several pre-cut ADTS files (files 2.. are assumed to start with --lead seconds of overlap).
// Reads ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY from the repo's .env (which wins over the ambient environment).
// Writes the formatted transcript to --out and a JSON sidecar to --out + ".json". Prints progress/timings only
// (never the key; transcript text only with --print). No dependencies beyond the installed esbuild.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

export function loadEnv() {
  const env = { ...process.env };
  for (const dir of [repo, process.cwd()]) {
    try {
      for (const l of fs.readFileSync(path.join(dir, '.env'), 'utf8').split(/\r?\n/)) {
        const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"?([^"]*)"?\s*$/);
        if (m) env[m[1]] = m[2]; // .env wins over ambient env
      }
      break;
    } catch {
      /* try next */
    }
  }
  return env;
}

/** Bundles the TS sources on the fly (esbuild API) into a temp ESM file outside the repo and imports it. */
export async function loadModules() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-live-'));
  const entry = path.join(dir, 'entry.ts');
  const g = path.join(repo, 'src', 'gateway', 'index.ts').replace(/\\/g, '/');
  const t = path.join(repo, 'src', 'transcript', 'index.ts').replace(/\\/g, '/');
  fs.writeFileSync(entry, `export * from '${g}';\nexport * from '${t}';\n`);
  const outfile = path.join(dir, 'bundle.mjs');
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
  return import(pathToFileURL(outfile).href);
}

/** fetch-based HttpClient (Node). Non-2xx are returned; timeouts/network errors throw. */
export function fetchHttpClient() {
  return async (req) => {
    const init = { method: req.method, headers: req.headers, body: req.body };
    if (req.timeoutMs) init.signal = AbortSignal.timeout(req.timeoutMs);
    const r = await fetch(req.url, init);
    const text = await r.text();
    const headers = {};
    r.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    return { status: r.status, headers, text };
  };
}

// ---------- ADTS handling ----------
const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Scans an ADTS stream; returns frame offsets/lengths and the sample rate. */
export function scanAdts(buf) {
  let pos = 0;
  while (pos + 7 < buf.length && !(buf[pos] === 0xff && (buf[pos + 1] & 0xf0) === 0xf0)) pos++;
  const frames = [];
  let sampleRate = 0;
  while (pos + 7 <= buf.length) {
    if (!(buf[pos] === 0xff && (buf[pos + 1] & 0xf0) === 0xf0)) break;
    const len = ((buf[pos + 3] & 3) << 11) | (buf[pos + 4] << 3) | (buf[pos + 5] >> 5);
    if (len < 7 || pos + len > buf.length) break;
    if (!sampleRate) sampleRate = SAMPLE_RATES[(buf[pos + 2] >> 2) & 15] ?? 44100;
    frames.push({ offset: pos, length: len });
    pos += len;
  }
  if (!frames.length) throw new Error('not an ADTS AAC stream');
  return { frames, sampleRate, frameSec: 1024 / sampleRate, durationSec: (frames.length * 1024) / sampleRate };
}

function cutFrames(buf, frames, first, last) {
  return new Uint8Array(buf.subarray(frames[first].offset, frames[last - 1].offset + frames[last - 1].length));
}

/** Splits one ADTS file into ~equal segments with `overlap` seconds of lead on segments 2.. */
export function splitAdts(buf, { segmentSeconds, overlap }) {
  const { frames, frameSec, durationSec } = scanAdts(buf);
  const n = Math.max(1, Math.round(durationSec / segmentSeconds));
  const per = Math.ceil(frames.length / n);
  const items = [];
  const segments = [];
  for (let i = 0; i < n; i++) {
    const start = i * per;
    const end = Math.min(frames.length, (i + 1) * per);
    if (start >= end) break;
    const lead = i === 0 ? 0 : Math.min(start, Math.round(overlap / frameSec));
    const item = { index: i, startSec: start * frameSec, endSec: end * frameSec, leadOverlapSec: lead * frameSec, firstFrame: start - lead, lastFrame: end };
    items.push(item);
    segments.push({ plan: item, bytes: cutFrames(buf, frames, start - lead, end), mime: 'audio/aac', fileName: `seg${i}.aac` });
  }
  return { plan: { items, maxSegmentSeconds: segmentSeconds, overlapSeconds: overlap }, segments, durationSec };
}

/** Pre-cut ADTS files; files 2.. are assumed to begin with `lead` seconds repeating the previous file's end. */
export function planFromFiles(bufs, lead) {
  const items = [];
  const segments = [];
  let t = 0;
  bufs.forEach((buf, i) => {
    const { frames, durationSec } = scanAdts(buf);
    const l = i === 0 ? 0 : lead;
    const item = { index: i, startSec: t, endSec: t + durationSec - l, leadOverlapSec: l, firstFrame: 0, lastFrame: frames.length };
    t = item.endSec;
    items.push(item);
    segments.push({ plan: item, bytes: new Uint8Array(buf), mime: 'audio/aac', fileName: `seg${i}.aac` });
  });
  return { plan: { items, maxSegmentSeconds: Math.max(...items.map((x) => x.endSec - x.startSec)), overlapSeconds: lead }, segments, durationSec: t };
}

// ---------- pipeline ----------
/**
 * Runs transcribeSegment over all segments (sequentially with continuity hints, in parallel without) and stitches.
 * opts: { model, language, glossary, attendees, continuity, tailCount, temperature, log }
 */
export async function runPipeline(mods, llm, { plan, segments, durationSec }, opts) {
  const { transcribeSegment, continuityFrom, stitchTranscript } = mods;
  const log = opts.log ?? (() => {});
  const hintsBase = { model: opts.model, language: opts.language ?? 'ko', glossary: opts.glossary, attendees: opts.attendees, temperature: opts.temperature };
  const parts = [];
  const doOne = async (seg, previous) => {
    const t0 = Date.now();
    const r = await transcribeSegment(llm, seg, { ...hintsBase, previous });
    log(`segment ${seg.plan.index}: ${((Date.now() - t0) / 1000).toFixed(1)}s, ${r.utterances.length} utterances, tokens ${r.usage?.promptTokens ?? '?'}/${r.usage?.completionTokens ?? '?'}`);
    return r;
  };
  if (opts.continuity === false) {
    parts.push(...(await Promise.all(segments.map((s) => doOne(s, undefined)))));
  } else {
    let prior;
    for (const seg of segments) {
      const r = await doOne(seg, prior);
      parts.push(r);
      prior = continuityFrom(r, prior, opts.tailCount ?? 6);
    }
  }
  const transcript = stitchTranscript(parts, plan, durationSec);
  return { parts, transcript };
}

// ---------- CLI ----------
function parseArgs(argv) {
  const files = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) files.push(a);
    else if (['print', 'no-continuity'].includes(a.slice(2))) o[a.slice(2)] = true;
    else o[a.slice(2)] = argv[++i];
  }
  return { files, o };
}

async function main() {
  const { files, o } = parseArgs(process.argv.slice(2));
  if (!files.length || !o.out) {
    console.error('usage: node scripts/live-transcribe.mjs <audio.aac | seg files...> --out <path> [--model m] [--segment-seconds n] [--overlap s] [--lead s] [--glossary a,b] [--attendees x,y] [--no-continuity] [--tail n] [--temperature t] [--print]');
    process.exit(2);
  }
  const env = loadEnv();
  const base = env.ANTHROPIC_BASE_URL;
  const key = env.ANTHROPIC_API_KEY;
  if (!base || !key) {
    console.error('Missing ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY (.env)');
    process.exit(2);
  }
  const mods = await loadModules();
  const llm = mods.createLlmClient(fetchHttpClient(), { baseUrl: base, apiKey: key });

  const bufs = files.map((f) => fs.readFileSync(f));
  let input;
  if (files.length === 1) {
    if (!/\.aac$/i.test(files[0])) {
      console.error('Only raw ADTS .aac input is supported by this script (m4a splitting lives in src/audio).');
      process.exit(2);
    }
    input = splitAdts(bufs[0], { segmentSeconds: Number(o['segment-seconds'] ?? 360), overlap: Number(o.overlap ?? 3) });
  } else {
    input = planFromFiles(bufs, Number(o.lead ?? 3));
  }
  const list = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter(Boolean) : undefined);
  const opts = {
    model: o.model ?? 'gemini/gemini-3.5-flash',
    language: 'ko',
    glossary: list(o.glossary),
    attendees: list(o.attendees),
    continuity: !o['no-continuity'],
    tailCount: o.tail ? Number(o.tail) : 6,
    temperature: o.temperature !== undefined ? Number(o.temperature) : undefined,
    log: (m) => console.log(m),
  };
  console.log(`audio ${input.durationSec.toFixed(1)}s -> ${input.segments.length} segment(s), model ${opts.model}, continuity ${opts.continuity}`);
  const t0 = Date.now();
  const { parts, transcript } = await runPipeline(mods, llm, input, opts);
  const wall = (Date.now() - t0) / 1000;

  fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
  const text = mods.formatTranscript(transcript);
  fs.writeFileSync(o.out, text + '\n', 'utf8');
  const sum = (f) => parts.reduce((s, p) => s + (f(p) ?? 0), 0);
  const sidecar = {
    config: { model: opts.model, continuity: opts.continuity, glossary: opts.glossary ?? null, attendees: opts.attendees ?? null, tailCount: opts.tailCount, temperature: opts.temperature ?? null },
    plan: input.plan,
    durationSec: input.durationSec,
    wallSec: wall,
    totals: { promptTokens: sum((p) => p.usage?.promptTokens), completionTokens: sum((p) => p.usage?.completionTokens), latencyMs: sum((p) => p.latencyMs) },
    segments: parts.map((p) => ({ index: p.index, latencyMs: p.latencyMs, usage: p.usage, roster: p.roster, utterances: p.utterances, rawText: p.rawText })),
    transcript,
  };
  fs.writeFileSync(o.out + '.json', JSON.stringify(sidecar, null, 1), 'utf8');
  const speakers = new Set(transcript.utterances.map((u) => u.speaker).filter(Boolean));
  console.log(`done in ${wall.toFixed(1)}s: ${transcript.utterances.length} utterances, ${speakers.size} speaker labels, ${transcript.gaps.length} gaps, tokens ${sidecar.totals.promptTokens}/${sidecar.totals.completionTokens}`);
  console.log(`wrote ${o.out} and ${o.out}.json`);
  if (o.print) console.log('\n' + text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    const msg = String(e?.userMessage ? `${e.message} | ${e.userMessage}` : e?.message ?? e);
    console.error('FAILED:', msg.split(process.env.ANTHROPIC_API_KEY ?? '\u0000').join('***'));
    process.exit(1);
  });
}
