import { describe, expect, it } from 'vitest';
import { classifyProject, type ClassifyInput } from '../../src/llm/classify';
import { buildClassifyUser, CLASSIFY_SCHEMA } from '../../src/llm/prompts/classify';
import { validateJson } from '../../src/llm/schema';
import { UNSORTED_PROJECT } from '../../src/vault';
import { FakeLlm, jsonResult } from './fakeLlm';
import { makeMeta, makeTranscript } from './fixtures';

function input(over: Partial<ClassifyInput> = {}): ClassifyInput {
  return {
    projects: [
      { name: '알파', stateFirstLine: '2차 시안 검토 중' },
      { name: '베타', stateFirstLine: '' },
    ],
    transcript: makeTranscript(),
    meta: makeMeta(),
    model: 'light-model',
    ...over,
  };
}

const answer = (o: Record<string, unknown>) =>
  jsonResult({ project: '알파', is_new: false, confidence: 'high', reason: '제목에 알파가 있음', ...o });

describe('classifyProject', () => {
  it('matches an existing project exactly and sends the light model request', async () => {
    const llm = new FakeLlm([answer({})]);
    const r = await classifyProject(llm, input());
    expect(r).toEqual({ project: '알파', isNew: false, method: 'llm', confidence: 'high', reason: '제목에 알파가 있음' });
    const call = llm.calls[0];
    expect(call.model).toBe('light-model');
    expect(call.jsonSchema?.name).toBe('project_choice');
    expect('temperature' in call).toBe(false);
    const user = String(call.messages[1].content);
    expect(user).toContain('- 알파: 2차 시안 검토 중');
    expect(user).toContain('- 베타: (상태 없음)');
    expect(user).toContain('<transcript_head>');
  });

  it('matches by normalised name and returns the exact existing spelling', async () => {
    const llm = new FakeLlm([answer({ project: ' 알 파 ' }), answer({ project: 'ALPHA' })]);
    expect((await classifyProject(llm, input())).project).toBe('알파');
    const r2 = await classifyProject(llm, input({ projects: [{ name: 'Alpha', stateFirstLine: '' }] }));
    expect(r2.project).toBe('Alpha');
    expect(r2.isNew).toBe(false);
  });

  it('never invents a project: an unknown name only becomes a suggestion', async () => {
    const llm = new FakeLlm([
      answer({ project: '감마/신규', is_new: true, confidence: 'high' }),
      answer({ project: '감마', is_new: false, confidence: 'medium' }),
      answer({ project: '///', is_new: true, confidence: 'high' }),
    ]);
    const a = await classifyProject(llm, input());
    expect(a).toMatchObject({ project: UNSORTED_PROJECT, isNew: false, method: 'llm', suggestedProject: '감마 신규' });
    const b = await classifyProject(llm, input());
    expect(b).toMatchObject({ project: UNSORTED_PROJECT, isNew: false, suggestedProject: '감마' });
    const c = await classifyProject(llm, input());
    expect(c.project).toBe(UNSORTED_PROJECT);
    expect('suggestedProject' in c).toBe(false);
  });

  it('files an existing project at medium confidence but not at low', async () => {
    const llm = new FakeLlm([answer({ confidence: 'medium' }), answer({ confidence: 'low' })]);
    expect(await classifyProject(llm, input())).toMatchObject({ project: '알파', confidence: 'medium' });
    expect((await classifyProject(llm, input())).project).toBe(UNSORTED_PROJECT);
  });

  it('maps null project and low confidence to Unsorted', async () => {
    const llm = new FakeLlm([answer({ project: null }), answer({ confidence: 'low' })]);
    expect((await classifyProject(llm, input())).project).toBe(UNSORTED_PROJECT);
    expect((await classifyProject(llm, input())).project).toBe(UNSORTED_PROJECT);
  });

  it('never throws: LLM errors become a fallback choice', async () => {
    const llm = new FakeLlm([new Error('network down'), jsonResult({ nope: true }), jsonResult({ nope: true })]);
    const a = await classifyProject(llm, input());
    expect(a.method).toBe('fallback');
    expect(a.project).toBe(UNSORTED_PROJECT);
    expect(a.reason).toContain('network down');
    const b = await classifyProject(llm, input());
    expect(b.method).toBe('fallback');
    expect(b.confidence).toBeNull();
  });

  it('skips the LLM when there are no projects, however long the transcript is', async () => {
    const t = makeTranscript();
    t.utterances.push({ startSec: 300, speaker: '김하늘', text: '길게 말합니다 '.repeat(100) });
    const llm = new FakeLlm([]);
    const r = await classifyProject(llm, input({ projects: [], transcript: t }));
    expect(llm.calls).toHaveLength(0);
    expect(r.project).toBe(UNSORTED_PROJECT);
    expect(r.method).toBe('fallback');
  });

  it('limits the transcript head to 3000 chars', () => {
    const t = makeTranscript();
    t.utterances.push({ startSec: 300, speaker: '김하늘', text: '가'.repeat(5000) });
    const u = buildClassifyUser(input({ transcript: t }));
    const head = u.slice(u.indexOf('<transcript_head>\n') + 18, u.indexOf('\n</transcript_head>'));
    expect(head.length).toBe(3000);
  });

  it('answer fixtures are schema-valid', () => {
    expect(validateJson(CLASSIFY_SCHEMA, { project: null, is_new: false, confidence: 'low', reason: 'x' })).toEqual([]);
  });

  it('allowNew: with no project the model is still asked, and a new name carries confidence and is_new', async () => {
    const none = new FakeLlm([]);
    const early = await classifyProject(none, input({ projects: [] }));
    expect(early.project).toBe(UNSORTED_PROJECT);
    expect(none.calls).toHaveLength(0);

    const llm = new FakeLlm([answer({ project: '감마 출시', is_new: true, confidence: 'high' })]);
    const r = await classifyProject(llm, input({ projects: [], allowNew: true }));
    expect(llm.calls).toHaveLength(1);
    expect(r).toMatchObject({ project: UNSORTED_PROJECT, method: 'llm', suggestedProject: '감마 출시', suggestedConfidence: 'high', suggestedIsNew: true });
    expect(String(llm.calls[0].messages[1].content)).toContain('(없음)');
  });
});
