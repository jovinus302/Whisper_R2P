import { describe, expect, it } from 'vitest';
import { proposeAssistantActions } from '../../src/assistant/propose';
import { InvalidInputError, LlmCallError } from '../../src/vault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { seed } from './helpers';

const reply = (actions: unknown[]) => ({ reply: '이해했습니다.', actions });
const decisionAdd = {
  type: 'decision_add',
  ref: null,
  text: '새 결정',
  owner: null,
  due: null,
  wrong: null,
  right: null,
  category: null,
  project: null,
  why: '요청',
};

describe('proposeAssistantActions', () => {
  it('sends adviseModel and the schema and validates the reply', async () => {
    const s = await seed();
    const llm = new FakeLlm([jsonResult(reply([decisionAdd]))]);
    const deps = { ...s.deps, llm };
    deps.settings.llm.adviseModel = 'advise-x';
    const p = await proposeAssistantActions(deps, { meetingPath: s.meetingPath, instruction: '결정 하나 넣어줘', history: [] });
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].model).toBe('advise-x');
    expect(llm.calls[0].jsonSchema?.name).toBe('assistant_actions');
    expect(p.result.actions[0].action).toMatchObject({ type: 'decision_add', text: '새 결정' });
    expect(p.repaired).toBe(false);
  });

  it('repairs an invalid first reply', async () => {
    const s = await seed();
    const llm = new FakeLlm([jsonResult({ reply: 'x' }), jsonResult(reply([]))]);
    const p = await proposeAssistantActions({ ...s.deps, llm }, { meetingPath: s.meetingPath, instruction: '안녕', history: [] });
    expect(llm.calls).toHaveLength(2);
    expect(p.repaired).toBe(true);
    expect(p.result.actions).toEqual([]);
  });

  it('rejects an empty or too long instruction before any call', async () => {
    const s = await seed();
    const llm = new FakeLlm([]);
    const deps = { ...s.deps, llm };
    await expect(proposeAssistantActions(deps, { meetingPath: s.meetingPath, instruction: '   ', history: [] })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(proposeAssistantActions(deps, { meetingPath: s.meetingPath, instruction: 'a'.repeat(1001), history: [] })).rejects.toThrow('1000자');
    expect(llm.calls).toHaveLength(0);
  });

  it('turns an LLM failure into LlmCallError', async () => {
    const s = await seed();
    const llm = new FakeLlm([new Error('boom')]);
    const err = await proposeAssistantActions({ ...s.deps, llm }, { meetingPath: s.meetingPath, instruction: '해줘', history: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmCallError);
    expect((err as LlmCallError).stage).toBe('assistant');
  });

  it('uses instructions of remembered turns for provenance', async () => {
    const s = await seed();
    const add = { ...decisionAdd, type: 'glossary_add', text: null, right: '새용어', why: '요청' };
    const llm = new FakeLlm([jsonResult(reply([add]))]);
    const history = [{ instruction: '새용어를 기억해줘', reply: '네', actionLabels: [], applied: [], fingerprint: null }];
    const p = await proposeAssistantActions({ ...s.deps, llm }, { meetingPath: s.meetingPath, instruction: '다시 해줘', history });
    expect(p.result.actions[0].defaultOn).toBe(true);
  });
});
