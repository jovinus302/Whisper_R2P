#!/usr/bin/env node
// Node end-to-end runner for src/pipeline/transcribeRecording: m4a -> segments -> gateway -> transcript.
// Usage:
//   node scripts/e2e-transcribe.mjs <audio.m4a> <outDir> [--max-seconds 900] [--max-bytes 15000000] [--overlap 8] [--max-tokens n] [--timeout-ms n]
//        [--model m] [--glossary a,b] [--attendees x,y] [--allow-gaps] [--fail-segment N] [--restart] [--redo i,j]
//   --roster-notes, --identity-rule <strict|preferNew>, --temperature <x>, --tail-count <n>   prompt/continuity experiment options (defaults = app defaults).
// Reads ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY from the repo's .env (which wins over the ambient environment; the key is never printed).
// Resumable: job state lives in <outDir>/job, so rerunning with the same settings only requests pending/failed segments.
//   --fail-segment N  makes segment N fail in this run (to test resume); rerun without it.
//   --fake-413-over B makes the wrapper refuse (as a 413 too_large, without calling the gateway) every request whose audio is above B bytes,
//                     to exercise the size fallback (split + learned ceiling) for free.
//   --restart         on a plan mismatch restart instead of aborting (default: abort).
//   --redo i,j        marks the stored segments i,j as failed before running, so only those are requested again
//                     (continuity for them is rebuilt from the stored earlier segments). Needs an existing job in <outDir>/job.
// Writes <outDir>/transcript.json and <outDir>/transcript.md ([hh:mm:ss] speaker: text). Prints progress/statistics only, no transcript text.
// No dependencies beyond the installed esbuild (the TS sources are bundled into a temp file and imported).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchHttpClient, loadEnv } from './live-transcribe.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadModules() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-e2e-'));
  const src = (p) => path.join(repo, 'src', p).replace(/\\/g, '/');
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(
    entry,
    [
      `export * from '${src('gateway/index.ts')}';`,
      `export * from '${src('transcript/index.ts')}';`,
      `export * from '${src('pipeline/transcribeRecording.ts')}';`,
      `export { JobStore } from '${src('jobs/store.ts')}';`,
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

/** Filesystem-backed JobFileIO (text files). */
function fsJobIO() {
  return {
    async read(p) {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    },
    async write(p, c) {
      fs.writeFileSync(p, c, 'utf8');
    },
    async rename(from, to) {
      fs.renameSync(from, to);
    },
    async remove(p) {
      fs.rmSync(p, { force: true });
    },
    async list(folder) {
      try {
        return fs.readdirSync(folder, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.join(folder, d.name));
      } catch {
        return [];
      }
    },
    async mkdirp(folder) {
      fs.mkdirSync(folder, { recursive: true });
    },
  };
}

/** Raw audio bytes in a chat request, and its approximate JSON body size (audio goes out as base64: +33%). */
function audioBytesOf(req) {
  let n = 0;
  for (const m of req.messages) if (Array.isArray(m.content)) for (const p of m.content) if (p.type === 'audio') n += p.bytes.length;
  return n;
}
function bodyBytesOf(req) {
  let n = 300; // JSON envelope, model, params
  for (const m of req.messages) {
    if (typeof m.content === 'string') n += Buffer.byteLength(m.content);
    else for (const p of m.content) n += p.type === 'audio' ? Math.ceil(p.bytes.length / 3) * 4 + 60 : Buffer.byteLength(p.text ?? '') + 40;
  }
  return n;
}

function parseArgs(argv) {
  const pos = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) pos.push(a);
    else if (['allow-gaps', 'restart', 'roster-notes'].includes(a.slice(2))) o[a.slice(2)] = true;
    else o[a.slice(2)] = argv[++i];
  }
  return { pos, o };
}

const hms = (s) => {
  s = Math.max(0, Math.floor(s));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};

async function main() {
  const { pos, o } = parseArgs(process.argv.slice(2));
  if (pos.length !== 2) {
    console.error('usage: node scripts/e2e-transcribe.mjs <audio.m4a> <outDir> [--max-seconds n] [--max-bytes n] [--overlap s] [--model m] [--glossary a,b] [--attendees x,y] [--allow-gaps] [--fail-segment N] [--restart] [--redo i,j]');
    process.exit(2);
  }
  const [audioPath, outDir] = pos.map((p) => path.resolve(p));
  const env = loadEnv();
  if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_API_KEY) {
    console.error('Missing ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY (.env)');
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const mods = await loadModules();
  const settings = {
    ...mods.DEFAULT_SETTINGS,
    maxSegmentSeconds: o['max-seconds'] ? Number(o['max-seconds']) : mods.DEFAULT_SETTINGS.maxSegmentSeconds,
    maxSegmentBytes: o['max-bytes'] ? Number(o['max-bytes']) : mods.DEFAULT_SETTINGS.maxSegmentBytes,
    overlapSeconds: o.overlap !== undefined ? Number(o.overlap) : mods.DEFAULT_SETTINGS.overlapSeconds,
  };
  const model = o.model ?? settings.transcribe.model;
  const list = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter(Boolean) : undefined);

  const realLlm = mods.createLlmClient(fetchHttpClient(), { baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY });
  const failSeg = o['fail-segment'] !== undefined ? Number(o['fail-segment']) : null;
  const fake413 = o['fake-413-over'] !== undefined ? Number(o['fake-413-over']) : null;
  let current = -1;
  const requested = [];
  const reqLog = []; // per-request size / latency / token usage (no content), written to <outDir>/requests.json
  const llm = {
    async chat(req) {
      requested.push(current);
      if (failSeg !== null && current === failSeg) throw new Error(`simulated failure of segment ${current}`);
      if (fake413 !== null && audioBytesOf(req) > fake413) {
        reqLog.push({ segment: current, audioBytes: audioBytesOf(req), ok: false, error: 'simulated 413', status: 413 });
        throw new mods.GatewayError('too_large', { status: 413, detail: 'request_too_large (simulated)' });
      }
      if (o['max-tokens'] && req.maxTokens === undefined) req.maxTokens = Number(o['max-tokens']);
      if (o['timeout-ms'] && req.timeoutMs === undefined) req.timeoutMs = Number(o['timeout-ms']);
      const t = Date.now();
      const rec = { segment: current, audioBytes: audioBytesOf(req), bodyBytes: bodyBytesOf(req), startedAtSec: (t - t0) / 1000 };
      reqLog.push(rec);
      try {
        const r = await realLlm.chat(req);
        Object.assign(rec, { ok: true, sec: (Date.now() - t) / 1000, usage: r.usage ?? null, textChars: r.text.length });
        return r;
      } catch (e) {
        Object.assign(rec, { ok: false, sec: (Date.now() - t) / 1000, error: String(e?.message ?? e).slice(0, 200), status: e?.status ?? null });
        throw e;
      } finally {
        fs.writeFileSync(path.join(outDir, 'requests.json'), JSON.stringify(reqLog, null, 1), 'utf8');
      }
    },
  };
  const jobs = new mods.JobStore(fsJobIO(), path.join(outDir, 'job'));
  if (o.redo) {
    // Job files are named <fingerprint>.json; an outDir holds the job of one recording.
    const jobsDir = path.join(outDir, 'job', 'jobs');
    const files = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f)) : [];
    if (files.length !== 1) {
      console.error(`--redo needs exactly one stored job in ${jobsDir} (found ${files.length})`);
      process.exit(2);
    }
    const stored = await jobs.loadJob(files[0].replace(/\.json$/, ''));
    if (!stored) {
      console.error('could not load the stored job');
      process.exit(2);
    }
    for (const i of String(o.redo).split(',').map((x) => Number(x.trim()))) {
      await jobs.markFailed(stored, i, 'redo');
      console.log(`segment ${i} marked for redo`);
    }
  }
  const t0 = Date.now();
  const stat = fs.statSync(audioPath);
  const source = { blob: new FileBlob(audioPath), name: path.basename(audioPath), lastModified: stat.mtimeMs };

  let tSeg = t0;
  const result = await mods.transcribeRecording({ llm, jobs, settings }, source, {
    model,
    glossary: list(o.glossary),
    attendees: list(o.attendees),
    allowGaps: !!o['allow-gaps'],
    rosterNotes: !!o['roster-notes'],
    identityRule: o['identity-rule'],
    temperature: o.temperature !== undefined ? Number(o.temperature) : undefined,
    maxTokens: o['max-tokens'] ? Number(o['max-tokens']) : undefined,
    timeoutMs: o['timeout-ms'] ? Number(o['timeout-ms']) : undefined,
    tailCount: o['tail-count'] !== undefined ? Number(o['tail-count']) : undefined,
    onPlanMismatch: async () => (o.restart ? 'restart' : 'abort'),
    onProgress: (p) => {
      if (p.stage === 'transcribe') {
        current = p.segmentIndex;
        tSeg = Date.now();
        console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] segment ${p.segmentIndex + 1}/${p.segmentCount} ...`);
      } else console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${p.stage}`);
    },
  });
  const wall = (Date.now() - t0) / 1000;
  void tSeg;
  console.log(`status: ${result.status}; wall ${wall.toFixed(1)}s; segments requested this run: [${requested.join(', ')}]`);

  if (result.status === 'aborted') {
    console.error('Stored job has a different segmentation; rerun with --restart to discard it.');
    process.exit(3);
  }
  const job = result.job;
  const plan = job.plan;
  console.log(`audio ${result.info.durationSec.toFixed(1)}s -> ${plan.items.length} segment(s) (max ${settings.maxSegmentSeconds}s, overlap ${settings.overlapSeconds}s); statuses: ${job.segments.map((s) => s.status).join(',')}`);
  if (result.status === 'cancelled') process.exit(4);
  if (result.status === 'partial') {
    console.log('failed segments: ' + result.failed.map((f) => `${f.index}(${String(f.error).slice(0, 120)})`).join('; '));
    process.exit(1);
  }

  const t = result.transcript;
  fs.writeFileSync(path.join(outDir, 'transcript.json'), JSON.stringify(t, null, 1), 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'transcript.md'),
    t.utterances.map((u) => (u.speaker ? `[${hms(u.startSec)}] ${u.speaker}: ${u.text}` : `[${hms(u.startSec)}] ${u.text}`)).join('\n') + '\n',
    'utf8',
  );
  const speakers = new Set(t.utterances.map((u) => u.speaker).filter(Boolean));
  const last = t.utterances.length ? t.utterances[t.utterances.length - 1].startSec : 0;
  if (result.warnings?.length) console.log('warnings: ' + result.warnings.map((w) => `${w.startSec.toFixed(0)}-${w.endSec.toFixed(0)}s ${w.flags.join('+')}`).join('; '));
  if (job.basePlan) console.log(`split job: ${job.basePlan.items.length} planned -> ${job.plan.items.length} segments; learnedMaxBytes ${job.learnedMaxBytes ?? '-'}`);
  console.log(`utterances ${t.utterances.length}, speakers ${speakers.size} [${[...speakers].join(', ')}], gaps ${t.gaps.length}, last timestamp ${hms(last)} of ${hms(t.durationSec)}`);
  console.log(`wrote ${path.join(outDir, 'transcript.json')} and transcript.md`);
}

main().catch((e) => {
  const key = process.env.ANTHROPIC_API_KEY;
  let msg = String(e?.userMessage ? `${e.message} | ${e.userMessage}` : e?.message ?? e);
  for (const k of [key, loadEnv().ANTHROPIC_API_KEY]) if (k) msg = msg.split(k).join('***');
  console.error('FAILED:', msg);
  process.exit(1);
});
