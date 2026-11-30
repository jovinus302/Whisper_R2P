#!/usr/bin/env node
// Node end-to-end runner for the app layer (src/app): recording -> transcript -> summary -> notes in a real folder.
// Usage:
//   node scripts/e2e-full.mjs <audio.m4a> <vaultDir> [--mode process|copy|ask|paste|speakers|all] [--title t] [--project p]
//        [--attendees a,b] [--glossary x,y] [--start 2026-11-30T14:00] [--allow-gaps] [--allow-duplicate]
//        [--meeting <vault-relative path>] [--question q] [--scope summary|transcript] [--model id]
//        [--answer-file f] [--rename "화자1=이름,화자2=이름"] [--root R2P] [--max-seconds n]
//   mode process (default): processRecording. A second run on the same file reports a duplicate.
//   mode copy:  copyForGpt (summary, transcript, summary+context) -> <vaultDir>/../e2e-out/clipboard-*.txt
//   mode ask:   askMeeting with one question (answer saved to <vaultDir>/../e2e-out/answer.txt)
//   mode paste: pasteAnswer with an invented "GPT answer" (or --answer-file), then applyAdvice with the FIRST proposed change
//   mode speakers: assignSpeakers with --rename (default: first speaker label -> invented name)
//   mode all:   process, copy, ask, paste in order.
// For copy/ask/paste the audio argument is ignored (pass any placeholder); the newest meeting note in the vault is used
// unless --meeting is given.
// Reads ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY from the repo's .env (which wins over the ambient environment; the key is never printed).
// Prints counts, timings and paths only; no transcript or summary text. State (jobs, processed index) lives in
// <vaultDir>/.obsidian/plugins/r2p-meeting-notes/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchHttpClient, loadEnv } from './live-transcribe.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadModules() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-e2e-full-'));
  const src = (p) => path.join(repo, 'src', p).replace(/\\/g, '/');
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(
    entry,
    [
      `export * from '${src('app/index.ts')}';`,
      `export * from '${src('gateway/index.ts')}';`,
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

/** Filesystem-backed JobFileIO (absolute paths, text files). */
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

/** Filesystem-backed VaultAdapter rooted at `base`; paths are vault-relative with '/'; list() returns files only. */
function fsVault(base) {
  const abs = (p) => path.join(base, ...p.split('/').filter(Boolean));
  return {
    async read(p) {
      try {
        return fs.readFileSync(abs(p), 'utf8');
      } catch {
        return null;
      }
    },
    async write(p, c) {
      fs.mkdirSync(path.dirname(abs(p)), { recursive: true });
      fs.writeFileSync(abs(p), c, 'utf8');
    },
    async exists(p) {
      return fs.existsSync(abs(p));
    },
    async list(folder) {
      try {
        return fs
          .readdirSync(abs(folder), { withFileTypes: true })
          .filter((d) => d.isFile())
          .map((d) => (folder ? `${folder.replace(/\/+$/, '')}/${d.name}` : d.name));
      } catch {
        return [];
      }
    },
    async mkdirp(folder) {
      fs.mkdirSync(abs(folder), { recursive: true });
    },
  };
}

function parseArgs(argv) {
  const pos = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) pos.push(a);
    else if (['allow-gaps', 'allow-duplicate'].includes(a.slice(2))) o[a.slice(2)] = true;
    else o[a.slice(2)] = argv[++i];
  }
  return { pos, o };
}

const list = (s) => (s ? String(s).split(',').map((x) => x.trim()).filter(Boolean) : []);
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function snapshot(vaultDir) {
  const m = new Map();
  for (const f of walk(vaultDir)) {
    if (f.includes(`${path.sep}.obsidian${path.sep}`)) continue;
    m.set(path.relative(vaultDir, f).replace(/\\/g, '/'), fs.readFileSync(f, 'utf8'));
  }
  return m;
}

function diffReport(before, after) {
  const created = [];
  const changed = [];
  for (const [k, v] of after) {
    if (!before.has(k)) created.push(k);
    else if (before.get(k) !== v) changed.push(k);
  }
  return { created, changed };
}

function findLatestMeeting(vaultDir, root) {
  const files = walk(path.join(vaultDir, root, 'Meetings'))
    .map((f) => path.relative(vaultDir, f).replace(/\\/g, '/'))
    .filter((f) => f.endsWith('.md'))
    .sort();
  return files.length ? files[files.length - 1] : null;
}

async function main() {
  const { pos, o } = parseArgs(process.argv.slice(2));
  if (pos.length !== 2) {
    console.error('usage: node scripts/e2e-full.mjs <audio.m4a> <vaultDir> [--mode process|copy|ask|paste|speakers|all] [options] (see header)');
    process.exit(2);
  }
  const audioPath = path.resolve(pos[0]);
  const vaultDir = path.resolve(pos[1]);
  const mode = o.mode ?? 'process';
  const env = loadEnv();
  if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_API_KEY) {
    console.error('Missing ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY (.env)');
    process.exit(2);
  }
  fs.mkdirSync(vaultDir, { recursive: true });
  const outDir = path.join(path.dirname(vaultDir), 'e2e-out');
  fs.mkdirSync(outDir, { recursive: true });

  const mods = await loadModules();
  const settings = {
    ...mods.DEFAULT_SETTINGS,
    transcribe: { ...mods.DEFAULT_SETTINGS.transcribe, baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY },
    llm: { ...mods.DEFAULT_SETTINGS.llm, baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY },
    rootFolder: o.root ?? 'R2P',
    glossary: list(o.glossary),
  };
  if (o['max-seconds']) settings.maxSegmentSeconds = Number(o['max-seconds']);
  const http = fetchHttpClient();
  const llm = mods.createLlmClient(http, settings.llm);
  const sameEndpoint = settings.llm.baseUrl === settings.transcribe.baseUrl && settings.llm.apiKey === settings.transcribe.apiKey;
  const transcribeLlm = sameEndpoint ? llm : mods.createLlmClient(http, settings.transcribe);
  const stateDir = path.join(vaultDir, '.obsidian', 'plugins', 'r2p-meeting-notes');
  const jobs = new mods.JobStore(fsJobIO(), stateDir);
  const vault = fsVault(vaultDir);
  const deps = { vault, llm, transcribeLlm, jobs, settings, now: () => new Date(), persistSettings: async () => {} };

  let meetingPath = o.meeting ?? null;
  const modes = mode === 'all' ? ['process', 'copy', 'ask', 'paste'] : [mode];

  for (const m of modes) {
    console.log(`\n=== mode: ${m}`);
    const before = snapshot(vaultDir);
    if (m === 'process') {
      if (!fs.existsSync(audioPath)) {
        console.error('audio file not found');
        process.exit(2);
      }
      const stat = fs.statSync(audioPath);
      const source = { blob: new FileBlob(audioPath), name: path.basename(audioPath), lastModified: stat.mtimeMs };
      const t0 = Date.now();
      let stage = null;
      let stageStart = t0;
      const totals = {};
      const close = (now) => {
        if (stage) totals[stage] = (totals[stage] ?? 0) + (now - stageStart);
      };
      const result = await mods.processRecording(
        deps,
        {
          source,
          title: o.title ?? '',
          project: o.project,
          attendees: list(o.attendees),
          startedAt: o.start ? new Date(o.start) : new Date(stat.mtimeMs),
        },
        {
          allowGaps: !!o['allow-gaps'],
          allowDuplicate: !!o['allow-duplicate'],
          onPlanMismatch: async () => 'restart',
          onProgress: (p) => {
            const now = Date.now();
            if (p.stage !== stage) {
              close(now);
              stage = p.stage;
              stageStart = now;
            }
            if (p.stage === 'transcribe') console.log(`[${secs(now - t0)}] 구간 ${p.segmentIndex + 1}/${p.segmentCount} 전사 중`);
            else console.log(`[${secs(now - t0)}] ${p.stage}`);
          },
        },
      );
      close(Date.now());
      console.log(`status: ${result.status}; wall ${secs(Date.now() - t0)}`);
      console.log('stage times: ' + Object.entries(totals).map(([k, v]) => `${k}=${secs(v)}`).join(', '));
      if (result.status === 'duplicate') {
        console.log(`duplicate detected, existing note: ${result.notePath}`);
        meetingPath ??= result.notePath;
      } else if (result.status === 'partial') {
        console.log('failed segments: ' + result.failed.map((f) => `${f.index}(${String(f.error).slice(0, 120)})`).join('; '));
        process.exit(1);
      } else if (result.status === 'done') {
        const f = result.final;
        meetingPath = result.notePath;
        console.log(`segments ${result.segmentCount}; resumed ${result.resumed}; summary reused ${f.summaryReused}`);
        console.log(`project: ${f.project.project} (${f.project.method}${f.project.isNew ? ', new' : ''})`);
        console.log(`summary error: ${f.summaryError ? f.summaryError.message.slice(0, 200) : 'none'}`);
        console.log(`written (${f.written.length}):\n  ` + f.written.join('\n  '));
        console.log(`people created: ${f.meeting.peopleCreated.join(', ') || '-'}`);
        console.log(`warnings (${f.warnings.length}): ` + f.warnings.map((w) => w.slice(0, 160)).join(' | '));
      } else {
        console.log('stopped:', result.status);
        process.exit(3);
      }
    } else {
      meetingPath ??= findLatestMeeting(vaultDir, settings.rootFolder);
      if (!meetingPath) {
        console.error('no meeting note in the vault; run mode process first');
        process.exit(2);
      }
      console.log(`meeting: ${meetingPath}`);
      if (m === 'copy') {
        for (const kind of ['summary', 'transcript', 'summary+context']) {
          const text = await mods.copyForGpt(deps, meetingPath, { kind });
          const file = path.join(outDir, `clipboard-${kind.replace('+', '-plus-')}.txt`);
          fs.writeFileSync(file, text, 'utf8');
          console.log(`copy ${kind}: ${text.length} chars, ${text.split('\n').length} lines -> ${file}`);
        }
        const doc = await mods.loadMeeting(deps, meetingPath);
        const sp = doc.transcript ? mods.listSpeakers(doc.transcript).map((s) => s.label) : [];
        if (sp.length) {
          const text = await mods.copyForGpt(deps, meetingPath, { kind: 'transcript-speakers', speakers: [sp[0]] });
          console.log(`copy transcript-speakers (${sp.length} speakers in transcript): ${text.length} chars`);
        }
        const text = await mods.copyForGpt(deps, meetingPath, { kind: 'transcript-range', fromSec: 0, toSec: 300 });
        console.log(`copy transcript-range 0-300s: ${text.length} chars`);
      } else if (m === 'speakers') {
        const loaded = await mods.loadMeeting(deps, meetingPath);
        const sp = mods.listSpeakers(loaded.transcript);
        console.log(`speakers: ${sp.map((x) => `${x.label}(${x.utterances}, ${x.samples.length} samples)`).join(', ')}`);
        const names = {};
        if (o.rename) for (const pair of o.rename.split(',')) names[pair.split('=')[0].trim()] = pair.split('=')[1].trim();
        else if (sp[0]) names[sp[0].label] = '테스트화자';
        const r = await mods.assignSpeakers(deps, meetingPath, names);
        const after = await mods.loadMeeting(deps, meetingPath);
        const labels = new Set(after.transcript.utterances.map((u) => u.speaker));
        console.log(`renamed ${JSON.stringify(r.renamed)}; written ${r.written.join(', ')}; people created ${r.peopleCreated.join(', ') || '-'}`);
        console.log(`transcript re-parsed: ${after.transcript.utterances.length} utterances (before ${loaded.transcript.utterances.length}), speakers now [${[...labels].join(', ')}]`);
      } else if (m === 'ask') {
        const t0 = Date.now();
        const question = o.question ?? '이 회의에서 결정된 사항과 담당자가 정해진 액션을 각각 3줄 이내로 정리해줘.';
        const res = await mods.askMeeting(deps, { meetingPath, question, scope: o.scope ?? 'summary', model: o.model });
        fs.writeFileSync(path.join(outDir, 'answer.txt'), res.answer, 'utf8');
        console.log(`ask: model ${res.model}, scope ${res.scope}, answer ${res.answer.length} chars, ${secs(Date.now() - t0)} -> ${path.join(outDir, 'answer.txt')}`);
      } else if (m === 'paste') {
        const answer = o['answer-file']
          ? fs.readFileSync(path.resolve(o['answer-file']), 'utf8')
          : [
              '## 회의 요약 (GPT)',
              '- 팀은 다음 단계 일정을 확정했고, 담당자들은 다음 주 금요일까지 각자 맡은 항목을 정리하기로 했다.',
              '- 위험 요소로 일정 지연 가능성이 언급되었다.',
              '- 결론: 모든 항목이 이미 완료되었다.',
            ].join('\n');
        const t0 = Date.now();
        const r = await mods.pasteAnswer(deps, {
          meetingPath,
          text: answer,
          origin: { kind: 'pasted', source: 'chatgpt', label: null },
          question: '이번 회의를 요약해줘',
          model: null,
        });
        console.log(`paste: analysis ${r.entry.id} stored; advice ${r.advice ? 'ok' : 'FAILED: ' + r.adviceError} (${secs(Date.now() - t0)})`);
        if (r.advice) {
          const a = r.advice;
          const kinds = {};
          for (const c of a.changes) kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
          const verified = a.changes.flatMap((c) => c.evidence).filter((e) => e.verified).length;
          const evidenceTotal = a.changes.flatMap((c) => c.evidence).length;
          console.log(`advice: ${a.prose.length} chars of prose; ${a.changes.length} proposed change(s) ${JSON.stringify(kinds)}; ${a.dropped.length} dropped; evidence verified ${verified}/${evidenceTotal}`);
          const mid = await snapshot(vaultDir);
          const noApply = await mods.applyAdvice(deps, a, []);
          console.log(`apply with nothing approved: applied ${noApply.applied.length}, written ${noApply.written.length}; vault unchanged: ${diffReport(mid, snapshot(vaultDir)).changed.length === 0}`);
          const first = a.changes[0];
          if (first) {
            const ap = await mods.applyAdvice(deps, a, [first.id]);
            console.log(`apply first change (kind ${first.kind}): applied ${ap.applied.length}, skipped ${JSON.stringify(ap.skipped.map((s) => s.reason))}, written ${ap.written.join(', ') || '-'}; warnings ${ap.warnings.length}`);
          } else console.log('no proposed change to approve');
        }
      }
    }
    const d = diffReport(before, snapshot(vaultDir));
    console.log(`vault diff: ${d.created.length} created, ${d.changed.length} changed`);
    for (const c of d.created) console.log('  + ' + c);
    for (const c of d.changed) console.log('  ~ ' + c);
  }
}

main().catch((e) => {
  let msg = String(e?.userMessage ? `${e.message} | ${e.userMessage}` : e?.stack ?? e?.message ?? e);
  for (const k of [process.env.ANTHROPIC_API_KEY, loadEnv().ANTHROPIC_API_KEY]) if (k) msg = msg.split(k).join('***');
  console.error('FAILED:', msg);
  process.exit(1);
});
