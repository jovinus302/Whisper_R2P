import { describe, expect, it } from 'vitest';
import { processPastedTranscript, processRecording } from '../../src/app';
import { fixtureSource } from '../audio/helpers';
import { FakeVault } from '../vault/fakeVault';
import { makeDeps, promptText, routingLlm } from './helpers';

const GLOSSARY = 'R2P/00 Context/Glossary.md';
const NOTE = '## 용어\n\n- R2P (약어) ← 알투피, 아르투피\n- 베타플로우\n';
const REPLY = {
  text: '[00:03] 화자1: 알투피에서 일정부터 확인하겠습니다 충분히 길게\n[00:09] 화자2: 베타 출시는 1월로 가야 합니다\n===ROSTER===\n화자1 — 진행자\n화자2 — 참석자',
};

const input = (over: Record<string, unknown> = {}) => ({
  source: fixtureSource('tone-silence.m4a'),
  title: '주간회의',
  project: '알파',
  attendees: ['김하늘', '이바다'],
  startedAt: new Date(2026, 10, 30, 14, 0, 0),
  ...over,
});

const transcriptOf = (v: FakeVault): string => [...v.files.entries()].find(([k]) => k.includes('(transcript)'))![1];
const userText = (reqs: { messages: unknown[] }[]): string[] => reqs.map((r) => promptText(r as never));

describe('glossary at processing time', () => {
  it('corrects the transcript before classify, summary and notes, and records term_fixes', async () => {
    const { llm, calls } = routingLlm({ transcribe: () => REPLY });
    const vault = new FakeVault({ [GLOSSARY]: NOTE });
    const { deps } = makeDeps(llm, {}, vault);
    const first = await processRecording(deps, input(), {}); // registers the project 알파
    expect(first.status).toBe('done');
    calls.length = 0;
    const r = await processRecording(deps, input({ project: '', source: fixtureSource('tone-silence-faststart.m4a') }), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.termFixCount).toBeGreaterThan(0);
    expect(transcriptOf(vault)).toContain('R2P에서');
    expect(transcriptOf(vault)).not.toContain('알투피');
    const summaryReq = calls.find((c) => c.jsonSchema?.name === 'meeting_summary')!;
    const classifyReq = calls.find((c) => c.jsonSchema?.name === 'project_choice')!;
    expect(promptText(summaryReq)).toContain('R2P에서');
    expect(promptText(summaryReq)).not.toContain('알투피에서');
    expect(promptText(classifyReq)).toContain('R2P에서');
    const note = vault.get(r.notePath);
    expect(note).toMatch(/term_fixes:/);
    expect(note).toContain('알투피 → R2P');

    // the job keeps the raw stitched text
    const fp = (note.match(/fingerprint: "?([0-9a-f]{64})/) ?? [])[1];
    const job = await deps.jobs.loadJob(fp);
    expect(JSON.stringify(job?.stitched)).toContain('알투피');

    // the transcription prompt: glossary term, project name and the mishearing paragraph
    const audioReq = calls.find((c) => c.messages.some((m) => Array.isArray(m.content)))!;
    const p = promptText(audioReq);
    expect(p).toContain('베타플로우');
    expect(p).toContain('알파');
    expect(p).toContain('알투피 / 아르투피 → R2P');
    expect(p).toContain('Known mishearings');
  });

  it('with the setting off nothing is replaced but the hints are still sent', async () => {
    const { llm, calls } = routingLlm({ transcribe: () => REPLY });
    const vault = new FakeVault({ [GLOSSARY]: NOTE });
    const { deps } = makeDeps(llm, { glossaryAutoFix: false }, vault);
    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.termFixCount).toBe(0);
    expect(transcriptOf(vault)).toContain('알투피에서');
    expect(vault.get(r.notePath)).not.toContain('term_fixes');
    const audioReq = calls.find((c) => c.messages.some((m) => Array.isArray(m.content)))!;
    expect(promptText(audioReq)).toContain('알투피 / 아르투피 → R2P');
  });

  it('no glossary note: no paragraph, nothing recorded', async () => {
    const { llm, calls } = routingLlm({ transcribe: () => REPLY });
    const { deps, vault } = makeDeps(llm);
    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.termFixCount).toBe(0);
    expect(promptText(calls.find((c) => c.messages.some((m) => Array.isArray(m.content)))!)).not.toContain('Known mishearings');
    expect(vault.files.has(GLOSSARY)).toBe(false);
  });

  it('reprocess in place reapplies a meeting-only term fix and creates no new transcript version', async () => {
    const { llm } = routingLlm({ transcribe: () => REPLY });
    const vault = new FakeVault({ [GLOSSARY]: NOTE });
    const { deps } = makeDeps(llm, {}, vault);
    const first = await processRecording(deps, input(), {});
    expect(first.status).toBe('done');
    if (first.status !== 'done') return;
    // a meeting-only fix (not in the glossary) that an earlier session wrote into transcript and audit list
    const tPath = [...vault.files.keys()].find((k) => k.includes('(transcript)'))!;
    vault.files.set(tPath, vault.get(tPath).replace('베타 출시는', '감마 출시는'));
    vault.files.set(first.notePath, vault.get(first.notePath).replace('\n---\n', '\nterm_fixes: ["베타 → 감마"]\n---\n'));
    const second = await processRecording(deps, input(), { allowDuplicate: true });
    expect(second.status).toBe('done');
    if (second.status !== 'done') return;
    expect(second.final.meeting.transcriptChange).toBe('none');
    expect(transcriptOf(vault)).toContain('감마 출시는');
    expect([...vault.files.keys()].filter((k) => k.includes('(transcript'))).toHaveLength(1);
  });

  it('a resume after the transcript is done applies the same correction', async () => {
    const { llm } = routingLlm({ transcribe: () => REPLY });
    const vault = new FakeVault({ [GLOSSARY]: NOTE });
    const { deps } = makeDeps(llm, {}, vault);
    const ctl = { aborted: false };
    const r1 = await processRecording(deps, input(), {
      signal: ctl,
      onProgress: (p) => {
        if (p.stage === 'summarize') ctl.aborted = true;
      },
    });
    expect(r1.status).toBe('cancelled');
    expect([...vault.files.keys()].some((k) => k.includes('(transcript)'))).toBe(false);
    const r2 = await processRecording(deps, input(), {});
    expect(r2.status).toBe('done');
    expect(transcriptOf(vault)).toContain('R2P에서');
  });

  it('pasted transcripts are corrected too', async () => {
    const { llm, calls } = routingLlm();
    const vault = new FakeVault({ [GLOSSARY]: NOTE });
    const { deps } = makeDeps(llm, {}, vault);
    const r = await processPastedTranscript(deps, {
      text: '김하늘 00:05\n알투피에서 일정부터 확인하겠습니다.\n\n이바다 01:10\n좋습니다.',
      title: '붙여넣기',
      project: '알파',
      attendees: [],
      startedAt: new Date(2026, 10, 30, 14, 0, 0),
    });
    expect(r.termFixCount).toBe(1);
    expect(transcriptOf(vault)).toContain('R2P에서');
    expect(userText(calls).some((t) => t.includes('R2P에서'))).toBe(true);
    expect(vault.get(r.notePath)).toContain('알투피 → R2P');
  });
});
