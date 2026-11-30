#!/usr/bin/env node
// Summary evaluation harness: runs the REAL summarise path (src/llm/summarizeMeeting) N times on one transcript
// file and scores every output. Measurement only; it never writes inside the repo.
//
// Usage:
//   node scripts/eval-summary.mjs <transcript.txt> --out <dir> [--runs 5] [--label name]
//        [--glossary "a,b" | --glossary-file f] [--attendees "x,y"] [--reference ref.txt]
//        [--date YYYY-MM-DD] [--title t] [--model id] [--judge-model id] [--no-judge] [--context-note] [--parallel 3]
//   <transcript.txt>  lines "[mm:ss] 화자N: text" (also hh:mm:ss, Clova style; parsed by src/transcript/parse.ts)
//   --glossary        terms the summariser may use to normalise (passed as SummarizeInput.glossary, like settings.glossary)
//   --attendees       attendee names (meeting header)
//   --reference       a hand-checked transcript of the same meeting; sent only to the judge, to classify how the
//                     summary treated terms the as-heard transcript got wrong (kept / flagged / guessed / fixed)
//   --rescore         recompute the deterministic scores of saved <out>/<label>/run-N.json (no gateway calls; keeps the stored judge result)
//   --rejudge         with --rescore: also run the judge again on the saved summaries (same judge version for before/after comparisons)
//   --context-note    also run the project-context update on each summary and score its new state
//   Output: <out>/<label>/run-N.json, run-N.md (rendered summary), aggregate.json; a table on stdout.
// Reads ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY from the repo .env (wins over the ambient env; never printed).
// The text sent to the gateway (transcript, reference) is never printed to stdout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchHttpClient, loadEnv } from './live-transcribe.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadMods() {
  const esbuild = await import(pathToFileURL(path.join(repo, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p-eval-summary-'));
  const src = (p) => path.join(repo, 'src', p).replace(/\\/g, '/');
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(
    entry,
    [
      `export * from '${src('gateway/index.ts')}';`,
      `export * from '${src('llm/index.ts')}';`,
      `export * from '${src('eval/summaryScore.ts')}';`,
      `export { parseTranscriptLines } from '${src('transcript/parse.ts')}';`,
      `export { renderCanonicalBody, emptySummary } from '${src('vault/index.ts')}';`,
      `export { DEFAULT_SETTINGS } from '${src('types.ts')}';`,
    ].join('\n'),
  );
  const outfile = path.join(dir, 'bundle.mjs');
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
  const mods = await import(pathToFileURL(outfile).href);
  fs.rmSync(dir, { recursive: true, force: true });
  return mods;
}

function parseArgs(argv) {
  const o = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['no-judge', 'context-note', 'rescore', 'rejudge'].includes(k)) o[k] = true;
      else o[k] = argv[++i];
    } else pos.push(a);
  }
  return { o, pos };
}

const list = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function runJudge(mods, llm, judgeModel, args) {
  const jr = await mods.callStructured(llm, {
    stage: 'summarize',
    model: judgeModel,
    system: mods.JUDGE_SYSTEM,
    messages: [{ role: 'user', content: mods.buildJudgeUser(args) }],
    schemaName: 'summary_judge',
    schema: mods.JUDGE_SCHEMA,
    maxTokens: 8000,
    timeoutMs: 240000,
  });
  return mods.parseJudgeJson(jr.value);
}

async function pool(n, items, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const { o, pos } = parseArgs(process.argv.slice(2));
  if (pos.length < 1 || !o.out) {
    console.error('usage: node scripts/eval-summary.mjs <transcript.txt> --out <dir> [--runs 5] [--label name] (see header)');
    process.exit(2);
  }
  const env = loadEnv();
  if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_API_KEY) {
    console.error('Missing ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY (.env)');
    process.exit(2);
  }
  const mods = await loadMods();
  const runs = Number(o.runs ?? 5);
  const label = o.label ?? 'run';
  const outDir = path.resolve(o.out, label);
  fs.mkdirSync(outDir, { recursive: true });

  const transcriptText = fs.readFileSync(path.resolve(pos[0]), 'utf8');
  const reference = o.reference ? fs.readFileSync(path.resolve(o.reference), 'utf8') : undefined;
  const glossary = [...list(o.glossary), ...(o['glossary-file'] ? fs.readFileSync(path.resolve(o['glossary-file']), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [])];
  const attendees = list(o.attendees);
  const meetingDate = o.date ?? today();
  const title = o.title ?? '평가용 회의';

  const utterances = mods.parseTranscriptLines(transcriptText);
  if (utterances.length === 0) {
    console.error('no transcript lines found');
    process.exit(2);
  }
  const last = utterances[utterances.length - 1].startSec;
  const transcript = { utterances, durationSec: last + 30, model: 'eval', source: 'import', gaps: [] };

  const settings = {
    ...mods.DEFAULT_SETTINGS,
    llm: { ...mods.DEFAULT_SETTINGS.llm, baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY },
  };
  const llm = mods.createLlmClient(fetchHttpClient(), settings.llm);
  const model = o.model ?? settings.llm.summarizeModel;
  const judgeModel = o['judge-model'] ?? settings.llm.adviseModel;

  const meta = { title, date: meetingDate, startTime: '14:00', durationMin: Math.max(1, Math.round(transcript.durationSec / 60)), attendees };
  const context = {
    project: '',
    isUnsorted: true,
    profile: '',
    state: '',
    openActions: [],
    glossary: '',
    recentMeetings: [],
    people: [],
    projects: [],
    trimmed: [],
    chars: 0,
  };
  const trText = utterances.map((u) => `${u.speaker ?? ''}: ${u.text}`).join('\n');
  const src = { transcript: trText, glossary, attendees, meetingDate, title };

  if (o.rescore) {
    const files = fs.readdirSync(outDir).filter((f) => /^run-\d+\.json$/.test(f)).sort();
    const metricsList = await pool(Number(o.parallel ?? 3), files, async (f) => {
      const full = path.join(outDir, f);
      const saved = JSON.parse(fs.readFileSync(full, 'utf8'));
      const body = fs.readFileSync(full.replace(/\.json$/, '.md'), 'utf8');
      const det = mods.scoreSummaryDeterministic(saved.summary, src);
      let raw = saved.judgeRaw ?? saved.judge;
      if (o.rejudge) raw = await runJudge(mods, llm, judgeModel, { transcript: transcriptText, summaryText: body, glossary, attendees, meetingDate, reference });
      const judge = raw ? mods.reconcileJudge(raw, body) : null;
      const metrics = mods.runMetrics(det, judge, saved.summary);
      fs.writeFileSync(full, JSON.stringify({ ...saved, det, judge, judgeRaw: raw, metrics }, null, 2), 'utf8');
      return metrics;
    });
    const agg = mods.aggregateRuns(metricsList);
    fs.writeFileSync(path.join(outDir, 'aggregate.json'), JSON.stringify({ label, runs: metricsList.length, requested: metricsList.length, aggregate: agg }, null, 2), 'utf8');
    console.log(`rescored ${metricsList.length} runs (mean / min / max)`);
    for (const [k, v] of Object.entries(agg)) console.log(`  ${k.padEnd(28)} ${String(v.mean).padStart(6)} / ${v.min} / ${v.max}`);
    return;
  }

  console.log(`eval-summary: label=${label} runs=${runs} utterances=${utterances.length} glossary=${glossary.length} attendees=${attendees.length} reference=${reference ? 'yes' : 'no'} model=${model}`);

  const perRun = await pool(Number(o.parallel ?? 3), Array.from({ length: runs }, (_, i) => i + 1), async (n) => {
    const t0 = Date.now();
    try {
      const res = await mods.summarizeMeeting(llm, { transcript, meta, context, model, outputLanguage: 'ko', glossary });
      const body = mods.renderCanonicalBody(res.summary);
      const det = mods.scoreSummaryDeterministic(res.summary, src);
      let judge = null;
      let judgeRaw = null;
      let judgeError = null;
      if (!o['no-judge']) {
        try {
          judgeRaw = await runJudge(mods, llm, judgeModel, { transcript: transcriptText, summaryText: body, glossary, attendees, meetingDate, reference });
          judge = mods.reconcileJudge(judgeRaw, body);
        } catch (e) {
          judgeError = e instanceof Error ? e.message : String(e);
        }
      }
      let contextNote = null;
      if (o['context-note']) {
        try {
          const proj = { project: 'eval', path: '', updated: null, lastMeeting: null, state: '', stateSource: null, stateHistory: [], decisions: [], actions: [], glossary: glossary.map((g) => `- ${g}`).join('\n'), meetings: [] };
          const prop = await mods.proposeContextUpdate(llm, { project: proj, summary: res.summary, meetingNote: 'eval', meetingDate, model, outputLanguage: 'ko' });
          const stateText = prop.newState ?? '';
          const srcWithSummary = { ...src, transcript: `${trText}\n${body}` };
          const empty = mods.emptySummary();
          const stateScore = mods.scoreSummaryDeterministic({ ...empty, summary: stateText.split(/\n+/).filter((l) => l.trim() !== '') }, srcWithSummary);
          contextNote = { newState: stateText, unsupported: stateScore.unsupported, flagMarkers: stateScore.flagMarkers };
        } catch (e) {
          contextNote = { error: e instanceof Error ? e.message : String(e) };
        }
      }
      const metrics = mods.runMetrics(det, judge, res.summary);
      fs.writeFileSync(path.join(outDir, `run-${n}.json`), JSON.stringify({ summary: res.summary, warnings: res.warnings, det, judge, judgeRaw, judgeError, contextNote, metrics }, null, 2), 'utf8');
      fs.writeFileSync(path.join(outDir, `run-${n}.md`), body, 'utf8');
      console.log(`run ${n}: ok ${Math.round((Date.now() - t0) / 1000)}s unsupported=${det.counts.total} silent=${metrics.silentCorrections} flagged=${metrics.flaggedUncertainties}${judgeError ? ` judgeError=${judgeError.slice(0, 80)}` : ''}`);
      return metrics;
    } catch (e) {
      console.log(`run ${n}: FAILED ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
      return null;
    }
  });

  const ok = perRun.filter(Boolean);
  const agg = mods.aggregateRuns(ok);
  fs.writeFileSync(path.join(outDir, 'aggregate.json'), JSON.stringify({ label, runs: ok.length, requested: runs, aggregate: agg }, null, 2), 'utf8');
  console.log(`\naggregate over ${ok.length}/${runs} runs (mean / min / max)`);
  for (const [k, v] of Object.entries(agg)) console.log(`  ${k.padEnd(28)} ${String(v.mean).padStart(6)} / ${v.min} / ${v.max}`);
  console.log(`\noutputs: ${outDir}`);
  if (ok.length === 0) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
