import { describe, expect, it } from 'vitest';
import { describeChange, formatActionFields } from '../../src/ui/logic/changeView';
import type { ProposedChange } from '../../src/vault';

const base = { id: 'r0c1', label: '라벨', rationale: '', evidence: [] };
type K<T extends ProposedChange['kind']> = Extract<ProposedChange, { kind: T }>;

describe('formatActionFields', () => {
  it('omits null parts and marks an inferred owner', () => {
    expect(formatActionFields({ task: '초안 작성', owner: '김하늘', ownerInferred: true, due: '2026-12-05' })).toBe(
      '초안 작성 — 담당 김하늘 (추정) · 기한 2026-12-05',
    );
    expect(formatActionFields({ task: '초안 작성', owner: null, ownerInferred: false, due: null })).toBe('초안 작성');
  });
});

describe('describeChange', () => {
  it('add_decision lands in the decision log', () => {
    const c: K<'add_decision'> = { ...base, kind: 'add_decision', text: '베타는 1월' };
    expect(describeChange(c, '알파')).toMatchObject({ target: '알파 › 결정 로그', before: null, after: '베타는 1월', disabledReason: null });
  });
  it('Unsorted disables only context kinds', () => {
    const d: K<'add_decision'> = { ...base, kind: 'add_decision', text: 'x' };
    const k: K<'keep_as_analysis'> = { ...base, kind: 'keep_as_analysis', analysisId: 'an-1' };
    expect(describeChange(d, 'Unsorted').disabledReason).toMatch(/미분류/);
    expect(describeChange(d, null).disabledReason).toMatch(/미분류/);
    expect(describeChange(k, null).disabledReason).toBeNull();
  });
  it('update_state flags a changed live state and uses the live text as before', () => {
    const c: K<'update_state'> = { ...base, kind: 'update_state', newState: '새 상태', previousState: '예전' };
    expect(describeChange(c, '알파', { state: '예전', openActions: [] })).toMatchObject({ before: '예전' });
    const v = describeChange(c, '알파', { state: '지금 바뀐 상태', openActions: [] });
    expect(v.before).toBe('지금 바뀐 상태');
    expect(v.note).toMatch(/현재 상태가 바뀌었습니다/);
  });
  it('resolve_action uses the live action and is disabled when it is gone', () => {
    const c: K<'resolve_action'> = { ...base, kind: 'resolve_action', actionId: 'a-1', actionTask: '원래 문구' };
    const live = { state: null, openActions: [{ id: 'a-1', task: '지금 문구', owner: '이준', due: null }] };
    expect(describeChange(c, '알파', live)).toMatchObject({ before: '지금 문구 — 담당 이준', after: '완료 처리', disabledReason: null });
    expect(describeChange(c, '알파', { state: null, openActions: [] }).disabledReason).toMatch(/이미 완료/);
    expect(describeChange(c, '알파').before).toBe('원래 문구');
  });
  it('correct_summary lists find -> replace pairs with an occurrence badge', () => {
    const c: K<'correct_summary'> = {
      ...base,
      kind: 'correct_summary',
      corrections: [
        { find: '1월', replace: '2월', occurrences: 2 },
        { find: 'A', replace: 'B', occurrences: 1 },
      ],
    };
    const v = describeChange(c, '알파');
    expect(v.target).toBe('회의 노트 › 정리본');
    expect(v.pairs).toEqual([
      { before: '1월', after: '2월', badge: '2곳' },
      { before: 'A', after: 'B', badge: null },
    ]);
  });
});
