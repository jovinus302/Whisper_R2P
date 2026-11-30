import { describe, expect, it } from 'vitest';
import { assertStrictSchema } from '../../src/llm';
import { ADVICE_SCHEMA } from '../../src/share/prompts/advise';
import { changesToContextUpdate, labelForChange, mapAdviceChanges, verifyQuote } from '../../src/share/changes';
import type { Advice, ProposedChange } from '../../src/vault';
import { analysis, projectCtx, rawChange, transcript } from './fixtures';

const ctx = { revision: 0, analysisId: analysis.id, project: projectCtx, transcript };

describe('ADVICE_SCHEMA', () => {
  it('is strict-mode compatible', () => {
    expect(() => assertStrictSchema(ADVICE_SCHEMA)).not.toThrow();
  });
});

describe('verifyQuote', () => {
  it('ignores spacing, case and punctuation', () => {
    expect(verifyQuote('베타 출시는 1월로 가야 합니다', transcript)).toBe(true);
    expect(verifyQuote('베타출시는1월로가야합니다!!', transcript)).toBe(true);
  });
  it('is false for unrelated, empty or missing transcript', () => {
    expect(verifyQuote('감마 출시는 2월', transcript)).toBe(false);
    expect(verifyQuote('...', transcript)).toBe(false);
    expect(verifyQuote('베타 출시는 1월로', null)).toBe(false);
  });
});

describe('mapAdviceChanges', () => {
  it('maps every kind, with ids r0c1.. and labels', () => {
    const { changes, dropped } = mapAdviceChanges(
      [
        rawChange({
          kind: 'add_decision',
          text: '베타 출시는 1월로 확정',
          evidence: [{ quote: '베타 출시는 1월로 가야 합니다', timestamp: '00:01:10' }],
        }),
        rawChange({ kind: 'add_action', task: '출시 체크리스트 작성', owner: '이바다', owner_inferred: true, due: '2026-12-10' }),
        rawChange({ kind: 'resolve_action', action_id: 'a-20261120-1000-1' }),
        rawChange({ kind: 'update_action', action_id: 'a-20261120-1000-1', due: '2026-12-12' }),
        rawChange({ kind: 'update_state', new_state: '알파는 1월 출시를 목표로 진행 중' }),
        rawChange({ kind: 'promote_to_canonical' }),
        rawChange({ kind: 'keep_as_analysis' }),
      ],
      ctx,
    );
    expect(dropped).toEqual([]);
    expect(changes.map((c) => c.id)).toEqual(['r0c1', 'r0c2', 'r0c3', 'r0c4', 'r0c5', 'r0c6', 'r0c7']);
    expect(changes.map((c) => c.kind)).toEqual([
      'add_decision',
      'add_action',
      'resolve_action',
      'update_action',
      'update_state',
      'promote_to_canonical',
      'keep_as_analysis',
    ]);
    const [dec, act, res, upd, st, pro] = changes;
    expect(dec.evidence).toEqual([{ quote: '베타 출시는 1월로 가야 합니다', timestamp: 70, verified: true }]);
    expect(act).toMatchObject({ task: '출시 체크리스트 작성', owner: '이바다', ownerInferred: true, due: '2026-12-10' });
    expect(res).toMatchObject({ actionId: 'a-20261120-1000-1', actionTask: '일정표 공유' });
    expect(upd).toMatchObject({ actionTask: '일정표 공유', due: '2026-12-12', task: null, owner: null });
    expect(st).toMatchObject({ previousState: '알파는 베타 연동 대기 중' });
    expect(pro).toMatchObject({ analysisId: 'an-20261130-1' });
    expect(dec.label).toBe('결정 추가: 베타 출시는 1월로 확정');
    expect(act.label).toBe('액션 추가: 출시 체크리스트 작성 — 이바다');
    expect(res.label).toBe('액션 완료 처리: 일정표 공유');
    expect(changes[6].label).toBe('추가 분석으로만 보관');
  });

  it('drops invalid changes with Korean reasons and never throws', () => {
    const { changes, dropped } = mapAdviceChanges(
      [
        rawChange({ kind: 'add_decision', text: '  ' }),
        rawChange({ kind: 'add_action', task: null }),
        rawChange({ kind: 'resolve_action', action_id: 'no-such-id' }),
        rawChange({ kind: 'resolve_action', action_id: 'a-20261120-1000-2' }),
        rawChange({ kind: 'update_action', action_id: 'a-20261120-1000-1' }),
        rawChange({ kind: 'update_state', new_state: '' }),
        rawChange({ kind: 'update_state', new_state: '첫 번째 상태' }),
        rawChange({ kind: 'update_state', new_state: '두 번째 상태' }),
        rawChange({ kind: 'promote_to_canonical' }),
        rawChange({ kind: 'promote_to_canonical' }),
      ],
      ctx,
    );
    expect(changes.map((c) => c.kind)).toEqual(['update_state', 'promote_to_canonical']);
    expect(changes.map((c) => c.id)).toEqual(['r0c1', 'r0c2']);
    expect(dropped).toHaveLength(7); // the repeated promote is ignored silently, not reported as a rejection
    expect(dropped.every((d) => d.reason.length > 0)).toBe(true);
  });

  it('forces analysisId and drops invalid due dates', () => {
    const { changes } = mapAdviceChanges(
      [rawChange({ kind: 'add_action', task: '할 일', due: '2026-02-30' })],
      { ...ctx, revision: 2 },
    );
    expect(changes[0]).toMatchObject({ id: 'r2c1', due: null });
  });

  it('treats placeholder owners as no owner', () => {
    const { changes } = mapAdviceChanges(
      [
        rawChange({ kind: 'add_action', task: '자료 정리', owner: 'null' }),
        rawChange({ kind: 'add_action', task: '자료 확인', owner: '미정', owner_inferred: true }),
        rawChange({ kind: 'update_action', action_id: 'a-20261120-1000-1', owner: 'None', due: '2026-12-12' }),
      ],
      ctx,
    );
    expect(changes[0]).toMatchObject({ owner: null });
    expect(changes[1]).toMatchObject({ owner: null });
    expect(changes[2]).toMatchObject({ owner: null, ownerInferred: null });
    expect(changes[0].label).toBe('액션 추가: 자료 정리');
  });

  it('drops a due that is only the object of the task and reports it', () => {
    const { changes, warnings } = mapAdviceChanges(
      [
        rawChange({ kind: 'add_action', task: '발표를 22일로 옮겨 달라고 요청', due: '2026-12-22' }),
        rawChange({ kind: 'add_action', task: '12월 22일까지 시안 제출', due: '2026-12-22' }),
      ],
      ctx,
    );
    expect(changes[0]).toMatchObject({ due: null });
    expect(changes[0].rationale).toContain('기한으로 보기 어려운 날짜를 제외함');
    expect(changes[1]).toMatchObject({ due: '2026-12-22' });
    expect(warnings).toHaveLength(1);
  });

  it('shows the update_state label without a leading list marker', () => {
    const { changes } = mapAdviceChanges([rawChange({ kind: 'update_state', new_state: '- 알파는 검토 중' })], ctx);
    expect(changes[0].label).toBe('현재 상태 갱신: 알파는 검토 중');
  });

  it('without a project only promote/keep survive', () => {
    const { changes, dropped } = mapAdviceChanges(
      [
        rawChange({ kind: 'add_decision', text: '결정' }),
        rawChange({ kind: 'update_state', new_state: '상태' }),
        rawChange({ kind: 'keep_as_analysis' }),
      ],
      { ...ctx, project: null },
    );
    expect(changes.map((c) => c.kind)).toEqual(['keep_as_analysis']);
    expect(dropped).toHaveLength(2);
    expect(dropped[0].reason).toContain('미분류');
  });

  it('marks unverified quotes', () => {
    const { changes } = mapAdviceChanges(
      [rawChange({ kind: 'add_decision', text: '결정', evidence: [{ quote: '없던 말', timestamp: null }] })],
      ctx,
    );
    expect(changes[0].evidence[0]).toEqual({ quote: '없던 말', timestamp: null, verified: false });
  });
});

describe('labelForChange', () => {
  it('truncates long previews with an ellipsis', () => {
    const long = '가'.repeat(60);
    const label = labelForChange({
      id: 'r0c1',
      kind: 'add_decision',
      rationale: '',
      evidence: [],
      text: long,
    } as unknown as Omit<ProposedChange, 'label'>);
    expect(label).toBe(`결정 추가: ${'가'.repeat(40)}…`);
  });
});

describe('changesToContextUpdate', () => {
  const advice = {
    id: 'adv-20261130160000',
    revision: 0,
    meetingPath: 'p',
    meetingNote: '2026-11-30 1400 주간회의',
    analysisId: analysis.id,
    project: '알파',
  } as unknown as Advice;
  const now = new Date(2026, 10, 30, 16, 0, 0);

  it('returns null when no context change is approved', () => {
    const { changes } = mapAdviceChanges([rawChange({ kind: 'promote_to_canonical' })], ctx);
    expect(changesToContextUpdate(advice, changes, projectCtx, now)).toBeNull();
  });

  it('builds provenance and new action ids x-YYYYMMDD-N', () => {
    const { changes } = mapAdviceChanges(
      [
        rawChange({ kind: 'add_decision', text: '결정 하나' }),
        rawChange({ kind: 'add_action', task: '새 일 1', owner: '김하늘' }),
        rawChange({ kind: 'add_action', task: '새 일 2' }),
        rawChange({ kind: 'resolve_action', action_id: 'a-20261120-1000-1', rationale: '완료됨' }),
        rawChange({ kind: 'update_state', new_state: '새 상태' }),
        rawChange({ kind: 'keep_as_analysis' }),
      ],
      ctx,
    );
    const withX = { ...projectCtx, actions: [...projectCtx.actions, { ...projectCtx.actions[0], id: 'x-20261130-3' }] };
    const u = changesToContextUpdate(advice, changes, withX, now);
    expect(u).not.toBeNull();
    expect(u!.source).toEqual({
      kind: 'approved',
      meetingNote: '2026-11-30 1400 주간회의',
      adviceId: 'adv-20261130160000',
      analysisId: 'an-20261130-1',
      changeIds: ['r0c1', 'r0c2', 'r0c3', 'r0c4', 'r0c5'],
    });
    expect(u!.date).toBe('2026-11-30');
    expect(u!.addActions.map((a) => a.id)).toEqual(['x-20261130-4', 'x-20261130-5']);
    expect(u!.addDecisions).toEqual([{ text: '결정 하나', analysisId: 'an-20261130-1' }]);
    expect(u!.resolveActions).toEqual([{ id: 'a-20261120-1000-1', evidence: '완료됨' }]);
    expect(u!.newState).toBe('새 상태');
    expect(u!.linkMeeting).toBeNull();
  });
});
