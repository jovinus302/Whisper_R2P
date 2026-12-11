import { describe, expect, it } from 'vitest';
import { findSplitSuggestions, loadMeeting, processPastedTranscript, type AppDeps } from '../../src/app';
import type { ChatRequest } from '../../src/types';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeDeps, promptText, routingLlm } from './helpers';

const Q = '하늘님, 보고서 다 됐어요? 네, 어제 올렸습니다. 그럼 다음 안건으로 넘어가죠.';

async function seed(blocks: string[] = [Q]) {
  const made = makeDeps(routingLlm().llm);
  const clock = (i: number): string => `${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
  const text = ['화자 1 00:00\n알파 일정부터 확인하겠습니다.', ...blocks.map((b, i) => `화자 ${(i % 2) + 2} ${clock((i + 1) * 20)}\n${b}`), `화자 1 ${clock((blocks.length + 1) * 20)}\n마지막으로 다음 주 회의를 잡겠습니다.`].join('\n\n');
  const res = await processPastedTranscript(made.deps, { text, title: '구간회의', project: '알파', attendees: [], startedAt: new Date(2026, 10, 30, 14, 0, 0) });
  return { ...made, path: res.notePath };
}
const withLlm = (deps: AppDeps, llm: FakeLlm): AppDeps => ({ ...deps, llm });
const ids = (req: ChatRequest): string[] => [...promptText(req).matchAll(/<block id="(b\d+)"/g)].map((m) => m[1]);

describe('findSplitSuggestions', () => {
  it('maps tokens to real speakers, sends no names and keeps the model speakers', async () => {
    const s = await seed();
    const llm = new FakeLlm([
      (req) => jsonResult({ blocks: ids(req).map((id) => ({ id, reason: '답이 붙어 있음', splits: [{ at: 1, who: 'S1', confidence: 'high' }, { at: 2, who: 'S0', confidence: 'high' }] })) }),
    ]);
    const r = await findSplitSuggestions(withLlm(s.deps, llm), s.path);
    expect(r.failed).toBe(false);
    expect(r.suggestions).toHaveLength(1);
    const g = r.suggestions[0];
    expect(g.index).toBe(1);
    expect(g.cuts).toEqual([1, 2]);
    expect(g.speakers).toEqual(['화자 2', '화자 1', '화자 2']);
    expect(g.confidence).toBe('high');
    const sent = promptText(llm.calls[0]);
    expect(sent).not.toMatch(/화자 [12]/);
    expect(sent).toContain('S1');
    expect(r.runId).toBeTruthy();
  });

  it('"new" gives a null speaker; low confidence, invalid at and same-speaker cuts are dropped', async () => {
    const s = await seed();
    const llm = new FakeLlm([
      (req) =>
        jsonResult({
          blocks: ids(req).map((id) => ({ id, reason: 'x', splits: [{ at: 1, who: 'new', confidence: 'medium' }, { at: 2, who: 'new', confidence: 'high' }, { at: 9, who: 'S1', confidence: 'high' }, { at: 0, who: 'S1', confidence: 'high' }] })),
        }),
    ]);
    const r = await findSplitSuggestions(withLlm(s.deps, llm), s.path);
    expect(r.suggestions[0].cuts).toEqual([1]); // at 2 repeats the previous "new" speaker
    expect(r.suggestions[0].speakers).toEqual(['화자 2', null]);
    expect(r.suggestions[0].confidence).toBe('medium');
    const low = new FakeLlm([(req) => jsonResult({ blocks: ids(req).map((id) => ({ id, reason: 'x', splits: [{ at: 1, who: 'S1', confidence: 'low' }] })) })]);
    expect((await findSplitSuggestions(withLlm(s.deps, low), s.path)).suggestions).toEqual([]);
  });

  it('logs the regex candidates the model rejected, without text', async () => {
    const s = await seed();
    const llm = new FakeLlm([(req) => jsonResult({ blocks: ids(req).map((id) => ({ id, reason: '', splits: [] })) })]);
    const r = await findSplitSuggestions(withLlm(s.deps, llm), s.path);
    expect(r.suggestions).toEqual([]);
    expect(r.modelRejected).toHaveLength(1);
    expect(r.modelRejected[0]).toMatchObject({ outcome: 'model-rejected', at: 1, cls: 'strong' });
    expect(JSON.stringify(r.modelRejected)).not.toContain('보고서');
  });

  it('every call failing gives failed=true and no suggestions', async () => {
    const s = await seed();
    const llm = new FakeLlm([new Error('down'), new Error('down')]);
    const r = await findSplitSuggestions(withLlm(s.deps, llm), s.path);
    expect(r).toMatchObject({ failed: true, suggestions: [] });
  });

  it('caps the checked blocks at 120 and says so', async () => {
    const s = await seed(Array.from({ length: 125 }, () => Q));
    const respond = (req: ChatRequest) => jsonResult({ blocks: ids(req).map((id) => ({ id, reason: '', splits: [] })) });
    const llm = new FakeLlm(Array.from({ length: 16 }, () => respond));
    const r = await findSplitSuggestions(withLlm(s.deps, llm), s.path);
    expect(r.truncated).toBe(true);
    expect(r.checked).toBe(120);
    const { transcript } = await loadMeeting(s.deps, s.path);
    expect(transcript!.utterances.length).toBeGreaterThan(120);
  });
});
