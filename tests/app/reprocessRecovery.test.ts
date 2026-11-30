import { describe, expect, it } from 'vitest';
import { processPastedTranscript, processRecording } from '../../src/app';
import { fixtureSource } from '../audio/helpers';
import { rawSummaryJson } from '../llm/fixtures';
import { CLOVA_TEXT, makeDeps, promptText, routingLlm } from './helpers';

const input = (over: Record<string, unknown> = {}) => ({
  source: fixtureSource('tone-silence.m4a'),
  title: '주간회의',
  project: '알파',
  attendees: ['김하늘', '이바다'],
  startedAt: new Date(2026, 10, 30, 14, 0, 0),
  ...over,
});

describe('reprocess recovery', () => {
  it('F5: a failed summary on an in-place reprocess leaves the note untouched, records nothing, and the retry reuses the transcript', async () => {
    const { llm, count } = routingLlm({ summary: () => (count.summary === 2 ? new Error('gateway down') : rawSummaryJson()) });
    const { deps, vault } = makeDeps(llm);
    const first = await processRecording(deps, input(), {});
    if (first.status !== 'done') throw new Error('expected done');
    const files = new Map(vault.files);
    const transcribed = count.transcribe;

    await expect(processRecording(deps, input(), { allowDuplicate: true })).rejects.toThrow();
    for (const [k, v] of files) expect(vault.get(k)).toBe(v);
    expect(vault.get(first.notePath)).toBe(files.get(first.notePath));

    const retry = await processRecording(deps, input(), { allowDuplicate: true });
    expect(retry.status).toBe('done');
    expect(count.transcribe).toBe(transcribed); // cheap retry: the job kept the transcript
    if (retry.status === 'done') {
      expect(retry.reprocessed).toBe('update');
      expect(retry.final.summaryError).toBeNull();
    }
  });

  it('F6: a retry of an unfinished retranscribe run keeps the segments finished in the first attempt', async () => {
    const { llm, count } = routingLlm({ summary: () => (count.summary === 2 ? new Error('gateway down') : rawSummaryJson()) });
    const { deps } = makeDeps(llm);
    await processRecording(deps, input(), {});
    const n = count.transcribe;
    await expect(processRecording(deps, input(), { allowDuplicate: true, retranscribe: true })).rejects.toThrow();
    expect(count.transcribe).toBe(n * 2);
    const retry = await processRecording(deps, input(), { allowDuplicate: true, retranscribe: true });
    expect(retry.status).toBe('done');
    expect(count.transcribe).toBe(n * 2); // not transcribed a third time
    if (retry.status === 'done') expect(retry.resumed).toBe(true);
  });

  it('retranscribe recreates the job from basePlan after a run-time split, without a plan-mismatch prompt', async () => {
    const { llm } = routingLlm();
    const { deps, io } = makeDeps(llm);
    await processRecording(deps, input(), {});
    const key = [...io.files.keys()].find((k) => k.includes('/jobs/') && k.endsWith('.json'))!;
    const job = JSON.parse(io.files.get(key)!);
    const basePlan = structuredClone(job.plan);
    const it0 = job.plan.items[0];
    const mid = (it0.startSec + it0.endSec) / 2;
    job.basePlan = basePlan;
    job.plan = { ...job.plan, items: [{ ...it0, index: 0, endSec: mid }, { ...it0, index: 1, startSec: mid }] };
    expect(job.completedAt).toBeDefined();
    io.files.set(key, JSON.stringify(job));

    let mismatches = 0;
    const r = await processRecording(deps, input(), {
      allowDuplicate: true,
      retranscribe: true,
      onPlanMismatch: async () => {
        mismatches++;
        return 'abort';
      },
    });
    expect(r.status).toBe('done');
    expect(mismatches).toBe(0);
    const after = JSON.parse(io.files.get(key)!);
    expect(after.plan).toEqual(basePlan);
    expect(after.basePlan).toBeUndefined();
  });

  it('glossary: settings and project glossary terms reach the summarize call (recording and pasted transcript)', async () => {
    const { llm, calls } = routingLlm();
    const { deps, vault } = makeDeps(llm, { glossary: ['온보딩봇'] });
    await processRecording(deps, input(), {});
    const pp = 'R2P/Projects/알파/알파.md';
    vault.files.set(pp, vault.get(pp).replace('- 용어: 설명', '- 스프린트: 두 주 단위 작업 묶음'));
    calls.length = 0;
    await processRecording(deps, input({ source: fixtureSource('tone-silence-faststart.m4a') }), {});
    const summarize = calls.find((c) => c.jsonSchema?.name === 'meeting_summary');
    expect(promptText(summarize!)).toContain('온보딩봇');
    expect(promptText(summarize!)).toContain('스프린트');

    calls.length = 0;
    await processPastedTranscript(deps, { text: CLOVA_TEXT, title: '붙여넣기', project: '알파', attendees: [], startedAt: new Date(2026, 10, 30, 16, 0, 0) });
    const pasted = calls.find((c) => c.jsonSchema?.name === 'meeting_summary');
    expect(promptText(pasted!)).toContain('온보딩봇');
    expect(promptText(pasted!)).toContain('스프린트');
  });
});
