import { describe, expect, it } from 'vitest';
import { applySummaryEdits, type SummaryEdit } from '../../src/app/summaryEdits';
import { newAction, type MeetingSummary } from '../../src/vault';
import { emptySummary } from '../../src/vault/summaryMarkdown';

const NAME = '2026-11-30 1400 회의';
const base = (): MeetingSummary => ({
  ...emptySummary(),
  summary: ['첫째', '둘째', '셋째'],
  decisions: [
    { text: '결정 하나', decidedBy: '김하늘', timestamps: [70] },
    { text: '결정 둘', decidedBy: null, timestamps: [] },
  ],
  actionItems: [
    newAction({ id: 'a-20261130-1400-1', task: '초안', owner: '화자 1', ownerInferred: true, due: '2026-12-04', timestamps: [200] }),
    newAction({ id: 'a-20261130-1400-3', task: '공유' }),
  ],
});
const run = (edits: SummaryEdit[], s = base(), existingText = '') => applySummaryEdits(s, edits, { meetingName: NAME, existingText });

describe('applySummaryEdits', () => {
  it('mixes edits and removes by original index', () => {
    const r = run([
      { id: 'x1', type: 'summary_remove', index: 0, why: '' },
      { id: 'x2', type: 'summary_edit', index: 2, text: '셋째 고침', why: '' },
    ]);
    expect(r.summary.summary).toEqual(['둘째', '셋째 고침']);
    expect(r.applied).toEqual(['x1', 'x2']);
  });

  it('result does not depend on the order of the edits', () => {
    const a: SummaryEdit = { id: 'x1', type: 'decision_remove', index: 0, why: '' };
    const b: SummaryEdit = { id: 'x2', type: 'decision_edit', index: 1, text: '둘 고침', why: '' };
    expect(run([a, b]).summary.decisions).toEqual(run([b, a]).summary.decisions);
    expect(run([a, b]).summary.decisions.map((d) => d.text)).toEqual(['둘 고침']);
  });

  it('appends adds and continues the id sequence after the highest existing index', () => {
    const r = run(
      [
        { id: 'x1', type: 'decision_add', text: '새 결정', why: '' },
        { id: 'x2', type: 'action_add', task: '새 일', owner: '이바다', due: '2026-12-10', why: '' },
        { id: 'x3', type: 'action_add', task: '또 일', owner: null, due: null, why: '' },
      ],
      base(),
      '^a-20261130-1400-7 어딘가의 옛 id',
    );
    expect(r.summary.decisions.map((d) => d.text)).toEqual(['결정 하나', '결정 둘', '새 결정']);
    expect(r.summary.decisions[2]).toMatchObject({ decidedBy: null, timestamps: [] });
    expect(r.summary.actionItems.map((a) => a.id)).toEqual(['a-20261130-1400-1', 'a-20261130-1400-3', 'a-20261130-1400-8', 'a-20261130-1400-9']);
    expect(r.summary.actionItems[2]).toMatchObject({ ownerInferred: false, done: false, timestamps: [], sourceNote: null, resolvedIn: null, history: [], owner: '이바다' });
  });

  it('skips an action edit whose id no longer matches', () => {
    const r = run([
      { id: 'x1', type: 'action_edit', index: 0, actionId: 'a-OTHER', task: 'x', owner: null, due: null, why: '' },
      { id: 'x2', type: 'action_remove', index: 1, actionId: 'a-OTHER', why: '' },
    ]);
    expect(r.skipped.map((x) => x.id)).toEqual(['x1', 'x2']);
    expect(r.skipped[0].reason).toBe('그 사이 할 일 목록이 바뀌었습니다.');
    expect(r.summary.actionItems).toHaveLength(2);
  });

  it('edits action fields; the owner edit clears the inferred mark', () => {
    const r = run([
      { id: 'x1', type: 'action_edit', index: 0, actionId: 'a-20261130-1400-1', task: null, owner: { set: '김철수' }, due: { set: null }, why: '' },
    ]);
    expect(r.summary.actionItems[0]).toMatchObject({ owner: '김철수', ownerInferred: false, due: null, task: '초안', timestamps: [200] });
    expect(r.delta.actionsEdited[0].before.owner).toBe('화자 1');
    expect(r.delta.actionsEdited[0].after.owner).toBe('김철수');
  });

  it('summary_set replaces all lines; delta lists are right', () => {
    const r = run([
      { id: 'x1', type: 'summary_set', lines: ['한 줄'], why: '' },
      { id: 'x2', type: 'decision_edit', index: 0, text: '고침', why: '' },
      { id: 'x3', type: 'decision_remove', index: 1, why: '' },
      { id: 'x4', type: 'action_remove', index: 1, actionId: 'a-20261130-1400-3', why: '' },
    ]);
    expect(r.summary.summary).toEqual(['한 줄']);
    expect(r.delta.decisionsEdited).toEqual([{ before: '결정 하나', after: '고침' }]);
    expect(r.delta.decisionsRemoved).toEqual(['결정 둘']);
    expect(r.delta.actionsRemoved.map((a) => a.id)).toEqual(['a-20261130-1400-3']);
    expect(r.summary.decisions[0]).toMatchObject({ text: '고침', decidedBy: '김하늘', timestamps: [70] });
  });

  it('does not mutate the input', () => {
    const s = base();
    const copy = structuredClone(s);
    run(
      [
        { id: 'x1', type: 'summary_remove', index: 0, why: '' },
        { id: 'x2', type: 'decision_edit', index: 0, text: 'x', why: '' },
        { id: 'x3', type: 'action_edit', index: 0, actionId: 'a-20261130-1400-1', task: 'y', owner: { set: 'z' }, due: null, why: '' },
      ],
      s,
    );
    expect(s).toEqual(copy);
  });
});
