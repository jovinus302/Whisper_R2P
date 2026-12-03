import { describe, expect, it } from 'vitest';
import { processRecording } from '../../src/app';
import type { FakeVault } from '../vault/fakeVault';
import { fixtureSource } from '../audio/helpers';
import { rawSummaryJson } from '../llm/fixtures';
import { makeDeps, promptText, routingLlm } from './helpers';

const input = (over: Record<string, unknown> = {}) => ({
  source: fixtureSource('tone-silence.m4a'),
  title: '주간회의',
  project: '알파',
  attendees: ['김하늘', '이바다'],
  startedAt: new Date(2026, 10, 30, 14, 0, 0),
  ...over,
});

const meetingFiles = (v: FakeVault) => [...v.files.keys()].filter((k) => /\/Meetings\/.*\.md$/.test(k));

describe('processRecording', () => {
  it('transcribes, summarizes and writes meeting, transcript, project note, pack and index', async () => {
    const { llm, count } = routingLlm();
    const { deps, vault, persisted } = makeDeps(llm);
    const stages: string[] = [];
    const r = await processRecording(deps, input(), { onProgress: (p) => stages.push(p.stage) });
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.notePath).toBe('R2P/Meetings/2026/11/2026-11-30 1400 주간회의.md');
    expect(r.resumed).toBe(false);
    expect(count.transcribe).toBe(1);
    expect(count.summary).toBe(1);
    expect(stages).toContain('transcribe');
    expect(stages).toEqual(expect.arrayContaining(['summarize', 'write', 'context', 'done']));

    const paths = [...vault.files.keys()];
    expect(paths).toContain('R2P/Transcripts/2026/11/2026-11-30 1400 주간회의 (transcript).md');
    expect(paths).toContain('R2P/Projects/알파/알파.md');
    expect(paths.some((p) => /알파.*(pack|Pack|context)/i.test(p) || p.includes('Context'))).toBe(true);
    expect(paths).toContain('R2P/00 Context/Index.md');
    expect(vault.get(r.notePath)).toContain('fingerprint:');
    expect(vault.get('R2P/Transcripts/2026/11/2026-11-30 1400 주간회의 (transcript).md')).toContain('화자1');

    // first successful processing scaffolds once and persists the flag
    expect(deps.settings.scaffolded).toBe(true);
    expect(persisted.n).toBe(1);
    expect(paths).toContain('R2P/CLAUDE.md');

    // processed index + completed job
    const fp = r.final.meeting.meetingPath;
    expect(fp).toBe(r.notePath);
    const job = await deps.jobs.loadJob((vault.get(r.notePath).match(/fingerprint: "?([0-9a-f]{64})/) ?? [])[1]);
    expect(job?.completedAt).toBeDefined();
    expect(job?.summary).not.toBeNull();
  });

  it('hands settings glossary, project glossary and attendees to the transcriber', async () => {
    const { llm, calls } = routingLlm();
    const { deps, vault } = makeDeps(llm, { glossary: ['온보딩'] });
    await processRecording(deps, input(), {}); // creates the project and registers it
    const pp = 'R2P/Projects/알파/알파.md';
    vault.files.set(pp, vault.get(pp).replace('- 용어: 설명', '- 스프린트: 두 주 단위 작업 묶음\n- 에이전트: 자동화 도우미'));
    calls.length = 0;
    await processRecording(deps, input({ source: fixtureSource('tone-silence-faststart.m4a') }), {});
    const audioReq = calls.find((c) => c.messages.some((m) => Array.isArray(m.content)));
    const text = promptText(audioReq!);
    expect(text).toContain('온보딩');
    expect(text).toContain('스프린트');
    expect(text).toContain('에이전트');
    expect(text).toContain('김하늘');
  });

  it('names the meeting from the summary when the title is empty, and keeps a typed title', async () => {
    const { llm } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    const r = await processRecording(deps, input({ title: '  ' }), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.notePath).toContain('베타 출시 일정 점검');
    expect(r.final).toMatchObject({ title: '베타 출시 일정 점검', titleAuto: true });
    expect(vault.get(r.notePath)).toContain('title_auto: true');
    const typed = await processRecording(deps, input({ title: '직접 정한 제목', source: fixtureSource('tone-silence-faststart.m4a') }), {});
    expect(typed.status).toBe('done');
    if (typed.status !== 'done') return;
    expect(typed.final).toMatchObject({ title: '직접 정한 제목', titleAuto: false });
    expect(vault.get(typed.notePath)).not.toContain('title_auto');
  });

  it('uses the file name when the title is empty and reads the glossary only for an existing project', async () => {
    const { llm } = routingLlm();
    const { deps } = makeDeps(llm, { autoTitle: false });
    const r = await processRecording(deps, input({ title: '  ', project: '새 알파' }), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.notePath).toContain('tone-silence');
    expect(r.final.project).toMatchObject({ project: '새 알파', isNew: true });
  });

  it('detects a duplicate and does not call any model; allowDuplicate updates the note in place', async () => {
    const { llm, calls, count } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    const first = await processRecording(deps, input(), {});
    expect(first.status).toBe('done');
    if (first.status === 'done') expect(first.reprocessed).toBeNull();
    const callsBefore = calls.length;
    const filesBefore = meetingFiles(vault).length;

    const second = await processRecording(deps, input(), {});
    expect(second).toMatchObject({ status: 'duplicate', notePath: first.status === 'done' ? first.notePath : '' });
    expect(calls.length).toBe(callsBefore);
    expect(meetingFiles(vault).length).toBe(filesBefore);

    const summaryBefore = count.summary;
    const third = await processRecording(deps, input(), { allowDuplicate: true });
    expect(third.status).toBe('done');
    if (third.status !== 'done' || first.status !== 'done') return;
    expect(third.reprocessed).toBe('update');
    expect(third.notePath).toBe(first.notePath);
    expect(meetingFiles(vault).length).toBe(filesBefore);
    // the cached summary was dropped (fresh model call) but the cached transcript segments were reused
    expect(count.summary).toBe(summaryBefore + 1);
    expect(count.transcribe).toBe(1);
    expect(third.resumed).toBe(true);
    expect(third.final.meeting.transcriptChange).toBe('none');
  });

  it("duplicateMode 'copy' creates a (2) note and leaves the processed index on the original", async () => {
    const { llm } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    const first = await processRecording(deps, input(), {});
    if (first.status !== 'done') throw new Error('expected done');
    const copy = await processRecording(deps, input(), { allowDuplicate: true, duplicateMode: 'copy' });
    expect(copy.status).toBe('done');
    if (copy.status !== 'done') return;
    expect(copy.reprocessed).toBe('copy');
    expect(copy.notePath).toContain('(2)');
    expect(meetingFiles(vault).length).toBe(2);
    const fp = (vault.get(first.notePath).match(/fingerprint: "?([0-9a-f]{64})/) ?? [])[1];
    expect(await deps.jobs.isProcessed(fp)).toBe(first.notePath);
  });

  it("a reviewed note gives 'locked' without any model call; overwriteReviewed proceeds", async () => {
    const { llm, calls } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    const first = await processRecording(deps, input(), {});
    if (first.status !== 'done') throw new Error('expected done');
    vault.files.set(first.notePath, vault.get(first.notePath).replace('status: auto', 'status: reviewed'));
    const n = calls.length;
    const locked = await processRecording(deps, input(), { allowDuplicate: true });
    expect(locked).toEqual({ status: 'locked', notePath: first.notePath });
    expect(calls.length).toBe(n);
    const forced = await processRecording(deps, input(), { allowDuplicate: true, overwriteReviewed: true });
    expect(forced.status).toBe('done');
  });

  it('retranscribe re-requests every segment', async () => {
    const { llm, count } = routingLlm();
    const { deps } = makeDeps(llm);
    await processRecording(deps, input(), {});
    const before = count.transcribe;
    const r = await processRecording(deps, input(), { allowDuplicate: true, retranscribe: true });
    expect(r.status).toBe('done');
    if (r.status === 'done') expect(r.resumed).toBe(false);
    expect(count.transcribe).toBe(before * 2);
  });

  it('cancel during the reprocess summary keeps the new summary for the resume', async () => {
    const flag = { aborted: false };
    const { llm, count } = routingLlm({
      summary: () => {
        if (count.summary >= 2) flag.aborted = true; // the reprocess summary (the 2nd call)
        return rawSummaryJson();
      },
    });
    const { deps, vault } = makeDeps(llm);
    const first = await processRecording(deps, input(), {});
    if (first.status !== 'done') throw new Error('expected done');
    const bytes = vault.get(first.notePath);
    const cancelled = await processRecording(deps, input(), { allowDuplicate: true, signal: flag });
    expect(cancelled.status).toBe('cancelled');
    expect(vault.get(first.notePath)).toBe(bytes);
    const summaries = count.summary;
    flag.aborted = false;
    const resumed = await processRecording(deps, input(), { allowDuplicate: true, signal: flag });
    expect(resumed.status).toBe('done');
    expect(count.summary).toBe(summaries); // reused, not paid for twice
    if (resumed.status === 'done') expect(resumed.final.summaryReused).toBe(true);
  });

  it('ignores a processed-index entry whose note was deleted', async () => {
    const { llm } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    const first = await processRecording(deps, input(), {});
    if (first.status !== 'done') throw new Error('expected done');
    vault.files.delete(first.notePath);
    const again = await processRecording(deps, input(), {});
    expect(again.status).toBe('done');
  });

  describe('partial failure and resume (4 segments)', () => {
    const small = { maxSegmentSeconds: 8, overlapSeconds: 3 };
    const replyFor = (n: number) => ({
      text: `[00:0${(n % 3) + 4}] 화자1: 구간 ${n} 발언입니다 충분히 길게 말합니다\n===ROSTER===\n화자1 — 진행자`,
    });

    it('returns partial without writing anything, then retry only re-requests the failed segment', async () => {
      let failing = true;
      const { llm, count } = routingLlm({
        transcribe: (_req, n) => (failing && n === 1 ? new Error('boom') : replyFor(n)),
      });
      const { deps, vault } = makeDeps(llm, small);
      const r1 = await processRecording(deps, input(), {});
      expect(r1.status).toBe('partial');
      if (r1.status !== 'partial') return;
      expect(r1.failed.map((f) => f.index)).toEqual([1]);
      expect(r1.segmentCount).toBeGreaterThanOrEqual(3);
      expect(count.summary).toBe(0);
      expect(meetingFiles(vault)).toEqual([]);
      const afterFirst = count.transcribe;

      failing = false;
      const r2 = await processRecording(deps, input(), {});
      expect(r2.status).toBe('done');
      if (r2.status !== 'done') return;
      expect(r2.resumed).toBe(true);
      expect(count.transcribe - afterFirst).toBe(1); // only the failed segment
      expect(count.summary).toBe(1);
    });

    it('allowGaps saves with the failed range marked in the transcript note', async () => {
      const { llm } = routingLlm({ transcribe: (_req, n) => (n === 1 || n >= 4 ? new Error('boom') : replyFor(n)) });
      const { deps, vault } = makeDeps(llm, small);
      const r1 = await processRecording(deps, input(), {});
      expect(r1.status).toBe('partial');
      const r2 = await processRecording(deps, input(), { allowGaps: true });
      expect(r2.status).toBe('done');
      const t = [...vault.files.entries()].find(([k]) => k.includes('(transcript)'));
      expect(t?.[1]).toContain('전사 실패');
    });
  });

  it('stores the summary in the job before writing: a failed write does not repeat the LLM call', async () => {
    const { llm, count } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    let armed = true;
    vault.failOnWrite = (path) => {
      if (armed && path.includes('/Meetings/')) {
        armed = false;
        return true;
      }
      return false;
    };
    await expect(processRecording(deps, input(), {})).rejects.toThrow();
    expect(count.summary).toBe(1);
    expect(meetingFiles(vault)).toEqual([]);

    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.final.summaryReused).toBe(true);
    expect(r.resumed).toBe(true);
    expect(count.summary).toBe(1); // not called again
    expect(count.transcribe).toBe(1); // segments reused as well
  });

  it('does not reuse a stored summary when another project is requested', async () => {
    const { llm, count } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    let armed = true;
    vault.failOnWrite = (path) => {
      if (armed && path.includes('/Meetings/')) {
        armed = false;
        return true;
      }
      return false;
    };
    await expect(processRecording(deps, input(), {})).rejects.toThrow();
    const r = await processRecording(deps, input({ project: '베타' }), {});
    expect(r.status).toBe('done');
    expect(count.summary).toBe(2);
  });

  it('writes a placeholder note when summarizing fails and skips the project context', async () => {
    const { llm } = routingLlm({ summary: () => new Error('gateway down') });
    const { deps, vault } = makeDeps(llm);
    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.final.summaryError).not.toBeNull();
    expect(r.final.context).toBeNull();
    expect(vault.files.has(r.notePath)).toBe(true);
    expect([...vault.files.keys()].some((k) => k.includes('(transcript)'))).toBe(true);
  });

  it('reports cancelled when the signal is already aborted and writes nothing', async () => {
    const { llm, count } = routingLlm();
    const { deps, vault } = makeDeps(llm);
    const r = await processRecording(deps, input(), { signal: { aborted: true } });
    expect(r.status).toBe('cancelled');
    expect(count.transcribe).toBe(0);
    expect(meetingFiles(vault)).toEqual([]);
  });

  it('classifies the project automatically when none is chosen', async () => {
    const { llm, count } = routingLlm();
    const { deps } = makeDeps(llm);
    await processRecording(deps, input(), {}); // registers project 알파
    const r = await processRecording(deps, input({ project: '', source: fixtureSource('tone-silence-faststart.m4a') }), {});
    expect(r.status).toBe('done');
    expect(count.classify).toBe(1);
    if (r.status === 'done') expect(r.final.project).toMatchObject({ project: '알파', method: 'llm' });
  });

  describe('cancel during finalize stages', () => {
    const cancelAt = async (when: 'classify' | 'summarize') => {
      const flag = { aborted: false };
      const { llm, count } = routingLlm({
        classify: () => {
          if (when === 'classify') flag.aborted = true;
          return { project: '알파', is_new: false, confidence: 'high', reason: '테스트' };
        },
        summary: () => {
          if (when === 'summarize') flag.aborted = true;
          return rawSummaryJson();
        },
      });
      const { deps, vault } = makeDeps(llm);
      const r = await processRecording(deps, input({ project: '' }), {
        signal: flag,
        // classify is the first step after the 'summarize' stage starts; abort right then
        onProgress: (p) => {
          if (when === 'classify' && p.stage === 'summarize') flag.aborted = true;
        },
      });
      return { r, count, deps, vault, flag, llm };
    };

    it('cancel after classify: no summary call, no note', async () => {
      const { r, count, vault } = await cancelAt('classify');
      expect(r.status).toBe('cancelled');
      expect(count.summary).toBe(0);
      expect(meetingFiles(vault)).toEqual([]);
    });

    it('cancel while summarizing: no note; resume reuses transcript and summary', async () => {
      const { r, count, vault, deps, flag } = await cancelAt('summarize');
      expect(r.status).toBe('cancelled');
      expect(meetingFiles(vault)).toEqual([]);
      flag.aborted = false;
      const r2 = await processRecording(deps, input({ project: '' }), { signal: flag });
      expect(r2.status).toBe('done');
      expect(count.transcribe).toBe(1);
      expect(count.summary).toBe(1);
      expect(meetingFiles(vault)).toHaveLength(1);
    });
  });
});
