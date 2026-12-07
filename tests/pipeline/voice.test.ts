import { beforeEach, describe, expect, it } from 'vitest';
import { inspectAudio, planSegments, releaseAudio } from '../../src/audio';
import { JobStore, type JobFileIO } from '../../src/jobs/store';
import { transcribeRecording, type PipelineProgress } from '../../src/pipeline/transcribeRecording';
import { DEFAULT_SETTINGS, type AudioSource, type R2PSettings } from '../../src/types';
import { fakeEmbedder, fakeRecording, fakeTranscriber, fakeVoiceDeps, truthAt, type PlanFacts } from '../voice/synth';

class FakeIO implements JobFileIO {
  files = new Map<string, string>();
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    this.files.set(p, c);
  }
  async rename(from: string, to: string) {
    const c = this.files.get(from)!;
    this.files.delete(from);
    this.files.set(to, c);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async list(folder: string) {
    return [...this.files.keys()].filter((k) => k.startsWith(folder + '/'));
  }
  async mkdirp() {}
}

const settings = (voice: R2PSettings['voiceSpeakers']): R2PSettings => ({ ...DEFAULT_SETTINGS, maxSegmentSeconds: 300, overlapSeconds: 3, voiceSpeakers: voice });

/** Second segment: the "model" swaps speakers 1 and 2 (an inconsistent roster across segments). */
const swapLabel = (seg: number, truth: number): string => (seg === 0 ? `화자${truth + 1}` : `화자${truth === 0 ? 2 : truth === 1 ? 1 : truth + 1}`);

async function planOf(source: AudioSource): Promise<PlanFacts> {
  const info = await inspectAudio(source);
  const plan = planSegments(info, { maxSegmentSeconds: 300, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
  releaseAudio(info);
  return {
    segStarts: plan.items.map((i) => i.startSec),
    leads: plan.items.map((i) => i.leadOverlapSec),
    segSeconds: plan.items.map((i) => i.endSec - i.startSec),
  };
}

type Result = Awaited<ReturnType<typeof transcribeRecording>>;
const speakersOf = (r: Result): string[] => (r.status === 'done' ? r.transcript.utterances.map((u) => u.speaker ?? '?') : []);

describe('speaker matching in the pipeline', () => {
  let source: AudioSource;
  let io: FakeIO;
  let jobs: JobStore;
  let tr: ReturnType<typeof fakeTranscriber>;

  async function setup(seconds = 600, label = swapLabel): Promise<void> {
    source = fakeRecording(seconds);
    io = new FakeIO();
    jobs = new JobStore(io, 'plugin');
    tr = fakeTranscriber({ ...(await planOf(source)), label });
  }
  beforeEach(() => setup());

  it("'off' leaves the transcript exactly as the model wrote it and never touches the voice dependencies", async () => {
    const voice = fakeVoiceDeps();
    const off = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('off'), voice }, source);
    expect(voice.loads).toBe(0);
    const modelLabels = speakersOf(off);
    expect(new Set(modelLabels).size).toBe(3);
    // the same transcript as a run without any voice dependency
    await setup();
    const none = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto') }, source);
    expect(off.status === 'done' && JSON.stringify(off.transcript.utterances.map((u) => [u.startSec, u.speaker]))).toBe(
      none.status === 'done' && JSON.stringify(none.transcript.utterances.map((u) => [u.startSec, u.speaker])),
    );
    expect(off.status === 'done' && off.job.voice).toBeUndefined();
  });

  it("'auto' relabels by voice before stitching, reports progress, and stores labels (not embeddings) in the job", async () => {
    const voice = fakeVoiceDeps();
    const progress: PipelineProgress[] = [];
    const r = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice }, source, { onProgress: (p) => progress.push(p) });
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    const m = new Map<number, string>();
    r.transcript.utterances.forEach((u) => {
      const t = truthAt(u.startSec + 3, 3);
      if (!m.has(t)) m.set(t, u.speaker!);
      expect(u.speaker).toBe(m.get(t));
    });
    expect(new Set(m.values()).size).toBe(3);
    expect(m.get(0)).toBe('화자1');
    const stages = progress.map((p) => p.stage);
    expect(stages.indexOf('speakers')).toBeGreaterThan(stages.lastIndexOf('transcribe'));
    expect(stages.indexOf('speakers')).toBeLessThan(stages.indexOf('stitch'));
    const last = progress.filter((p) => p.stage === 'speakers').at(-1)!;
    expect(last.voice!.total).toBeGreaterThan(10);
    expect(last.voice!.done).toBe(last.voice!.total);
    expect(r.job.voice?.status).toBe('applied');
    expect(r.job.voice?.model).toBe('testmodel');
    expect(JSON.stringify(r.job)).not.toMatch(/embedding/i);
    expect(voice.loads).toBe(1);
  });

  it('a rerun with the same job reuses the stored labels without loading the model again', async () => {
    const voice = fakeVoiceDeps();
    const a = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice }, source);
    const b = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice }, source);
    expect(voice.loads).toBe(1);
    expect(speakersOf(b)).toEqual(speakersOf(a));
    expect(tr.calls()).toBe(2);
  });

  it('a changed segment result clears job.voice', async () => {
    const a = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: fakeVoiceDeps() }, source);
    if (a.status !== 'done') throw new Error('not done');
    expect(a.job.voice).toBeDefined();
    await jobs.saveSegmentResult(a.job, a.job.segments[0].result!);
    expect(a.job.voice).toBeUndefined();
  });

  it("the job keeps the model's own labels: voice labels are applied to copies", async () => {
    const a = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: fakeVoiceDeps() }, source);
    if (a.status !== 'done') throw new Error('not done');
    const stored = a.job.segments[1].result!.utterances.filter((u) => u.speaker === '화자2').at(2)!; // truth speaker 0 under the swap
    expect(stored.speaker).toBe('화자2'); // the model's own label is still in the job
    expect(a.transcript.utterances.find((u) => u.text === stored.text)!.speaker).toBe('화자1');
  });

  it('cancelling during the stage returns cancelled and stores nothing', async () => {
    const abort = new AbortController();
    const voice = fakeVoiceDeps({ load: async () => fakeEmbedder({ delayMs: 1 }) });
    const r = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice }, source, {
      signal: abort.signal,
      onProgress: (p) => {
        if (p.stage === 'speakers' && p.voice && p.voice.done >= 3) abort.abort();
      },
    });
    expect(r.status).toBe('cancelled');
    if (r.status === 'cancelled') expect(r.job.voice).toBeUndefined();
  });

  it('an embedder failure keeps the model labels, records failed and shows one notice; a rerun tries again', async () => {
    const voice = fakeVoiceDeps({ load: async () => fakeEmbedder({ throwAt: 5 }) });
    const notices: string[] = [];
    const r = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice }, source, { onNotice: (t) => notices.push(t) });
    expect(r.status === 'done' && r.job.voice?.status).toBe('failed');
    expect(notices).toHaveLength(1);
    expect(new Set(speakersOf(r)).size).toBe(3);
    const voice2 = fakeVoiceDeps();
    const again = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: voice2 }, source);
    expect(voice2.loads).toBe(1);
    expect(again.status === 'done' && again.job.voice?.status).toBe('applied');
  });

  it('missing model files: skipped with one notice, model labels kept; a later run with the files present recomputes', async () => {
    const notices: string[] = [];
    const missing = fakeVoiceDeps({ prepare: async () => ({ ok: false, reason: 'download' }) });
    const r = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: missing }, source, { onNotice: (t) => notices.push(t) });
    expect(r.status === 'done' && r.job.voice).toMatchObject({ status: 'skipped', reason: 'assets:download' });
    expect(notices).toHaveLength(1);
    expect(missing.loads).toBe(0);
    const ok = fakeVoiceDeps();
    const r2 = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: ok }, source);
    expect(ok.loads).toBe(1);
    expect(r2.status === 'done' && r2.job.voice?.status).toBe('applied');
  });

  it('declining the download is silent', async () => {
    const notices: string[] = [];
    const v = fakeVoiceDeps({ prepare: async () => ({ ok: false, reason: 'declined' }) });
    await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: v }, source, { onNotice: (t) => notices.push(t) });
    expect(notices).toHaveLength(0);
  });

  it('the user skipping keeps the model labels for this job and stays skipped on resume', async () => {
    let skip = false;
    const voice = fakeVoiceDeps({ load: async () => fakeEmbedder({ delayMs: 1 }) });
    const r = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice }, source, {
      voiceSkip: () => skip,
      onProgress: (p) => {
        if (p.stage === 'speakers' && p.voice && p.voice.done >= 2) skip = true;
      },
    });
    expect(r.status === 'done' && r.job.voice).toMatchObject({ status: 'skipped', reason: 'user' });
    expect(new Set(speakersOf(r)).size).toBe(3);
    const again = fakeVoiceDeps();
    await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: again }, source);
    expect(again.loads).toBe(0);
  });

  it("a single-segment recording is left alone in 'auto' and processed in 'always'", async () => {
    await setup(200);
    const v1 = fakeVoiceDeps();
    const a = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: v1 }, source);
    expect(a.status === 'done' && a.job.voice).toBeUndefined();
    expect(v1.loads).toBe(0);
    await setup(200);
    const v2 = fakeVoiceDeps();
    const b = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('always'), voice: v2 }, source);
    expect(v2.loads).toBe(1);
    expect(b.status === 'done' && b.job.voice).toBeDefined();
  });

  it('labels already consistent with the voices are kept as they are (do no harm)', async () => {
    await setup(600, (_s, t) => `화자${t + 1}`);
    const r = await transcribeRecording({ llm: tr.llm, jobs, settings: settings('auto'), voice: fakeVoiceDeps() }, source);
    expect(r.status === 'done' && r.job.voice?.status).toBe('kept-model');
  });
});
