import { beforeEach, describe, expect, it } from 'vitest';
import { AudioFormatError, inspectAudio, planSegments, readSegment, releaseAudio } from '../../src/audio';
import { JobFileIO, JobStore } from '../../src/jobs/store';
import { transcribeRecording, type PipelineProgress } from '../../src/pipeline/transcribeRecording';
import { DEFAULT_SETTINGS, type AudioSource, type ChatRequest, type LlmClient, type R2PSettings } from '../../src/types';
import { fixtureSource } from '../audio/helpers';

class FakeIO implements JobFileIO {
  files = new Map<string, string>();
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    this.files.set(p, c);
  }
  async rename(from: string, to: string) {
    const c = this.files.get(from);
    if (c === undefined) throw new Error('missing');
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

const settings = (maxSegmentSeconds: number): R2PSettings => ({
  ...DEFAULT_SETTINGS,
  maxSegmentSeconds,
  overlapSeconds: 3,
});

const promptOf = (r: ChatRequest): string => {
  const c = r.messages[0].content;
  if (typeof c === 'string') return c;
  const t = c.find((p) => p.type === 'text');
  return t && t.type === 'text' ? t.text : '';
};
const audioLen = (r: ChatRequest): number => {
  const c = r.messages[0].content;
  if (typeof c === 'string') return -1;
  const a = c.find((p) => p.type === 'audio');
  return a && a.type === 'audio' ? a.bytes.length : -1;
};

const WORDS = [
  '사과 수확 일정을 다음 주까지 확정합니다',
  '배송 지연 문제는 물류팀이 책임지고 해결하겠습니다',
  '신규 대시보드 디자인 시안을 월요일에 공유드립니다',
  '분기 예산 검토 회의는 금요일 오후로 옮기겠습니다',
  '고객 설문 결과를 정리해서 공유 폴더에 올리겠습니다',
  '서버 점검은 토요일 새벽 두 시에 진행될 예정입니다',
  '채용 면접 일정을 인사팀과 다시 조율해 보겠습니다',
  '출시 전 마지막 품질 점검 항목을 함께 확인하죠',
];
const line = (i: number, k: number) => `${WORDS[i * 2 + k - 1]} 번호${i}${k}`;

describe('transcribeRecording', () => {
  let source: AudioSource;
  let io: FakeIO;
  let jobs: JobStore;
  /** audio byte length -> segment index (the fake LLM identifies the requested segment this way). */
  let lenToIndex: Map<number, number>;
  let leads: number[];

  beforeEach(async () => {
    source = fixtureSource('tone-silence.m4a');
    io = new FakeIO();
    jobs = new JobStore(io, 'plugin');
    const info = await inspectAudio(source);
    const plan = planSegments(info, { maxSegmentSeconds: 8, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
    lenToIndex = new Map();
    leads = plan.items.map((it) => it.leadOverlapSec);
    for (const it of plan.items) lenToIndex.set((await readSegment(source, info, it)).bytes.length, it.index);
    releaseAudio(info);
    expect(plan.items.length).toBeGreaterThanOrEqual(3);
  });

  function fakeLlm(opts: { failIndexes?: number[]; replies?: Record<number, string>; onCall?: (index: number, n: number) => void } = {}) {
    const reqs: ChatRequest[] = [];
    const requested: number[] = [];
    const llm: LlmClient = {
      async chat(req) {
        reqs.push(req);
        const idx = lenToIndex.get(audioLen(req));
        if (idx === undefined) {
          // settings with another segment length produce other byte lengths: answer generically
          requested.push(-1);
          return { text: '[00:05] 화자1: 다른 분할 발언입니다 충분히 길게\n===ROSTER===\n화자1 — 진행자' };
        }
        requested.push(idx);
        opts.onCall?.(idx, reqs.length);
        if (opts.failIndexes?.includes(idx)) throw new Error('boom');
        if (opts.replies && idx in opts.replies) return { text: opts.replies[idx] };
        const lead = leads[idx];
        // utterances sit after the lead so the stitcher keeps them
        const text =
          `[00:${String(Math.floor(lead + 1)).padStart(2, '0')}] 화자1: ${line(idx, 1)}\n` +
          `[00:${String(Math.floor(lead + 3)).padStart(2, '0')}] 화자2: ${line(idx, 2)}\n` +
          '===ROSTER===\n화자1 — 진행자\n화자2 — 참석자';
        return { text, usage: { promptTokens: 10, completionTokens: 5 } };
      },
    };
    return { llm, reqs, requested };
  }

  it('transcribes all segments in order, passes previous hints, stitches and releases the audio', async () => {
    const { llm, reqs, requested } = fakeLlm();
    const progress: PipelineProgress[] = [];
    const r = await transcribeRecording({ llm, jobs, settings: settings(8) }, source, { onProgress: (p) => progress.push(p) });
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(requested).toEqual([0, 1, 2, 3]);
    expect(reqs[0].model).toBe(DEFAULT_SETTINGS.transcribe.model);
    expect(promptOf(reqs[0])).not.toContain('continuation');
    for (let i = 1; i < reqs.length; i++) {
      const p = promptOf(reqs[i]);
      expect(p).toContain('continuation');
      expect(p).toContain('화자1 — 진행자');
      expect(p).toContain(`화자2: ${line(i - 1, 2)}`); // tail of the previous segment
      expect(p).not.toContain(line(i, 1));
    }
    const texts = r.transcript.utterances.map((u) => u.text);
    for (let i = 0; i < 4; i++) expect(texts).toContain(line(i, 1));
    expect(r.transcript.gaps).toEqual([]);
    const starts = r.transcript.utterances.map((u) => u.startSec);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    expect(r.job.stitched).toEqual(r.transcript);
    expect((await jobs.loadJob(r.info.fingerprint))?.stitched).toBeTruthy();
    expect(progress.map((p) => p.stage)).toEqual(['inspect', 'plan', 'transcribe', 'transcribe', 'transcribe', 'transcribe', 'stitch', 'done']);
    expect(progress.filter((p) => p.stage === 'transcribe').map((p) => p.segmentIndex)).toEqual([0, 1, 2, 3]);
    expect(progress[2].segmentCount).toBe(4);
    await expect(readSegment(source, r.info, r.job.plan.items[0])).rejects.toBeInstanceOf(AudioFormatError);
  });

  it('returns a partial result without stitching when a segment fails, then a rerun requests only that segment', async () => {
    const first = fakeLlm({ failIndexes: [2] });
    const r1 = await transcribeRecording({ llm: first.llm, jobs, settings: settings(8) }, source);
    expect(r1.status).toBe('partial');
    if (r1.status !== 'partial') return;
    expect(r1.failed).toEqual([{ index: 2, error: 'boom' }]);
    expect(first.requested).toEqual([0, 1, 2, 3]);
    expect(r1.job.stitched).toBeNull();
    // segment after the failure: roster kept, no adjacent tail
    const p3 = promptOf(first.reqs[3]);
    expect(p3).toContain('화자1 — 진행자');
    expect(p3).not.toContain(line(1, 2));

    // fresh store instance over the same files = resume from the job file
    const second = fakeLlm();
    const r2 = await transcribeRecording({ llm: second.llm, jobs: new JobStore(io, 'plugin'), settings: settings(8) }, source);
    expect(second.requested).toEqual([2]);
    expect(promptOf(second.reqs[0])).toContain(`화자2: ${line(1, 2)}`); // tail comes from the resumed file
    expect(r2.status).toBe('done');
    if (r2.status !== 'done') return;
    expect(r2.transcript.gaps).toEqual([]);
    expect(r2.transcript.utterances.map((u) => u.text)).toEqual(expect.arrayContaining([line(0, 1), line(1, 1), line(2, 1), line(3, 1)]));
  });

  it('a silent segment (empty reply or bare roster) is done, and the next one still gets the roster and the last tail', async () => {
    for (const silent of ['', '===ROSTER===', '===ROSTER===\n화자1 — 진행자\n화자2 — 참석자']) {
      const io2 = new FakeIO();
      const f = fakeLlm({ replies: { 1: silent } });
      const r = await transcribeRecording({ llm: f.llm, jobs: new JobStore(io2, 'plugin'), settings: settings(8) }, source);
      expect(r.status).toBe('done');
      if (r.status !== 'done') return;
      expect(r.job.segments[1].status).toBe('done');
      const p2 = promptOf(f.reqs[2]);
      expect(p2).toContain('화자1 — 진행자'); // roster carried over from segment 0
      expect(p2).toContain(`화자2: ${line(0, 2)}`); // tail of the last segment that had speech
      const texts = r.transcript.utterances.map((u) => u.text);
      expect(texts).toContain(line(0, 1));
      expect(texts).toContain(line(2, 1));
      expect(texts).not.toContain(line(1, 1));
      expect(r.transcript.gaps).toEqual([]);
    }
  });

  it('a silent recording stitches to an empty transcript without gaps', async () => {
    const f = fakeLlm({ replies: { 0: '===ROSTER===', 1: '', 2: '===ROSTER===', 3: '' } });
    const r = await transcribeRecording({ llm: f.llm, jobs, settings: settings(8) }, source);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.transcript.utterances).toEqual([]);
    expect(r.transcript.gaps).toEqual([]);
  });

  it('a prose reply (refusal) fails that segment instead of being stored as speech; a rerun fixes it', async () => {
    const f = fakeLlm({ replies: { 1: '죄송합니다. 이 오디오는 처리할 수 없습니다.' } });
    const r = await transcribeRecording({ llm: f.llm, jobs, settings: settings(8) }, source);
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    expect(r.failed.map((x) => x.index)).toEqual([1]);
    expect(r.failed[0].error).toContain('전사 응답 형식 오류');
    expect(r.failed[0].error).not.toContain('죄송합니다'); // no fragment of the reply in the message
    const again = fakeLlm();
    const r2 = await transcribeRecording({ llm: again.llm, jobs: new JobStore(io, 'plugin'), settings: settings(8) }, source);
    expect(again.requested).toEqual([1]);
    expect(r2.status).toBe('done');
  });

  it('asks what to do when the stored plan differs (abort leaves the job alone, restart redoes everything)', async () => {
    const a = fakeLlm();
    const r1 = await transcribeRecording({ llm: a.llm, jobs, settings: settings(8) }, source);
    expect(r1.status).toBe('done');
    const before = new Map(io.files);

    const b = fakeLlm();
    let asked = 0;
    const r2 = await transcribeRecording({ llm: b.llm, jobs, settings: settings(10) }, source, {
      onPlanMismatch: async () => (asked++, 'abort'),
    });
    expect(asked).toBe(1);
    expect(r2.status).toBe('aborted');
    expect(b.requested).toEqual([]);
    expect(io.files).toEqual(before);

    const c = fakeLlm();
    const r3 = await transcribeRecording({ llm: c.llm, jobs, settings: settings(10) }, source, { onPlanMismatch: async () => 'restart' });
    expect(r3.status).toBe('done');
    if (r3.status !== 'done') return;
    expect(c.requested.length).toBe(r3.job.plan.items.length);
    expect(r3.job.plan.maxSegmentSeconds).toBe(10);

    // matching plan: callback is not consulted and nothing is requested again
    const d = fakeLlm();
    let asked2 = 0;
    await transcribeRecording({ llm: d.llm, jobs, settings: settings(10) }, source, { onPlanMismatch: async () => (asked2++, 'abort') });
    expect(asked2).toBe(0);
    expect(d.requested).toEqual([]);
  });

  it('stops between segments when cancelled and resumes afterwards', async () => {
    const flag = { aborted: false };
    const a = fakeLlm({ onCall: () => void (flag.aborted = true) });
    const r1 = await transcribeRecording({ llm: a.llm, jobs, settings: settings(8) }, source, { signal: flag });
    expect(r1.status).toBe('cancelled');
    expect(a.requested).toEqual([0]);
    if (r1.status !== 'cancelled') return;
    expect(r1.job.segments.map((s) => s.status)).toEqual(['done', 'pending', 'pending', 'pending']);
    await expect(readSegment(source, r1.info, r1.job.plan.items[0])).rejects.toBeInstanceOf(AudioFormatError);

    const b = fakeLlm();
    const r2 = await transcribeRecording({ llm: b.llm, jobs, settings: settings(8) }, source);
    expect(b.requested).toEqual([1, 2, 3]);
    expect(r2.status).toBe('done');
  });

  it('allowGaps stitches what is there and records a gap for the failed segment', async () => {
    const a = fakeLlm({ failIndexes: [1] });
    const r = await transcribeRecording({ llm: a.llm, jobs, settings: settings(8) }, source, { allowGaps: true });
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.transcript.gaps).toHaveLength(1);
    expect(r.transcript.gaps[0].startSec).toBeCloseTo(8, 1);
    expect(r.transcript.gaps[0].endSec).toBeCloseTo(17.024, 1);
    const texts = r.transcript.utterances.map((u) => u.text);
    expect(texts).toContain(line(0, 1));
    expect(texts).not.toContain(line(1, 1));
    expect(texts).toContain(line(2, 1));
    expect(r.job.segments[1].status).toBe('failed');
  });
});
