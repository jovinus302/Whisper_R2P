import { describe, expect, it } from 'vitest';
import { proposeContextUpdate, type ContextProposalInput } from '../../src/llm/contextUpdate';
import { buildContextUpdateSystem, buildContextUpdateUser } from '../../src/llm/prompts/contextUpdate';
import { emptySummary, LlmCallError, type ActionItem, type ProjectContext } from '../../src/vault';
import { FakeLlm, jsonResult } from './fakeLlm';

const action = (id: string, task: string, over: Partial<ActionItem> = {}): ActionItem => ({
  id, task, owner: '김하늘', ownerInferred: false, due: null, done: false, doneDate: null,
  timestamps: [], sourceNote: '2026-11-23 1000 킥오프', resolvedIn: null, history: [], ...over,
});

const project: ProjectContext = {
  project: '알파',
  path: 'R2P/Projects/알파/알파.md',
  updated: '2026-11-23',
  lastMeeting: '2026-11-23 1000 킥오프',
  state: '알파는 시안 검토 단계',
  stateSource: null,
  stateHistory: [],
  decisions: [],
  actions: [
    action('a-1', '예산표 정리'),
    action('a-2', '시안 공유'),
    action('a-3', '이미 끝난 일', { done: true, doneDate: '2026-11-24' }),
  ],
  glossary: '- 시안: 디자인 초안',
  meetings: [],
};

function input(): ContextProposalInput {
  return {
    project,
    summary: { ...emptySummary(), summary: ['시안을 공유했다'] },
    meetingNote: '2026-11-30 1400 주간회의',
    meetingDate: '2026-11-30',
    model: 'sum-model',
    outputLanguage: 'ko',
  };
}

describe('proposeContextUpdate', () => {
  it('keeps only ids of open actions and reports the others as warnings', async () => {
    const llm = new FakeLlm([
      jsonResult({
        resolved: [
          { id: 'a-1', evidence: '정리 완료라고 말함' },
          { id: 'a-3', evidence: '이미 완료된 것' },
          { id: 'zzz', evidence: '없는 것' },
        ],
        updated: [
          { id: 'a-2', task: null, owner: '이바다', due: '2026-12-10', evidence: '담당 변경' },
          { id: 'nope', task: 'x', owner: null, due: null, evidence: 'y' },
          { id: 'a-2', task: null, owner: null, due: '2026-13-99', evidence: '무효 날짜만' },
        ],
        new_state: '알파는 시안 공유 완료',
      }),
    ]);
    const p = await proposeContextUpdate(llm, input());
    expect(p.resolveActions).toEqual([{ id: 'a-1', evidence: '정리 완료라고 말함' }]);
    expect(p.updateActions).toEqual([
      { id: 'a-2', task: null, owner: '이바다', ownerInferred: null, due: '2026-12-10', evidence: '담당 변경' },
    ]);
    expect(p.newState).toBe('알파는 시안 공유 완료');
    expect(p.warnings.length).toBe(4);
    expect(p.warnings.join('\n')).toContain('a-3');
    expect(p.warnings.join('\n')).toContain('zzz');
    expect(p.warnings.join('\n')).toContain('nope');
  });

  it('returns newState null when the state is unchanged (also modulo trailing whitespace)', async () => {
    const llm = new FakeLlm([
      jsonResult({ resolved: [], updated: [], new_state: '알파는 시안 검토 단계\n' }),
      jsonResult({ resolved: [], updated: [], new_state: '   ' }),
    ]);
    expect((await proposeContextUpdate(llm, input())).newState).toBeNull();
    expect((await proposeContextUpdate(llm, input())).newState).toBeNull();
  });

  it('uses the context_update schema, no temperature, and throws like summarize', async () => {
    const llm = new FakeLlm([jsonResult({ resolved: [], updated: [], new_state: 'x' }), new Error('down')]);
    await proposeContextUpdate(llm, input());
    expect(llm.calls[0].jsonSchema?.name).toBe('context_update');
    expect('temperature' in llm.calls[0]).toBe(false);
    expect(llm.calls[0].maxTokens).toBe(4000);
    await expect(proposeContextUpdate(llm, input())).rejects.toBeInstanceOf(LlmCallError);
  });

  it('prompt lists only open actions with ids', () => {
    const u = buildContextUpdateUser(input());
    expect(u).toContain('- [a-1] 예산표 정리 — 김하늘 (기한 없음)');
    expect(u).not.toContain('이미 끝난 일');
    expect(u).toContain('<meeting name="2026-11-30 1400 주간회의" date="2026-11-30">');
    expect(u).toContain('<current_state>\n알파는 시안 검토 단계\n</current_state>');
    expect(buildContextUpdateSystem('ko')).toContain('Output language: Korean (한국어)');
  });
});
