import { describe, expect, it } from 'vitest';
import type { ActionItem, DecisionLogEntry } from '../../src/vault';
import { actionGroups, groupDecisionsByMonth, packCopiedText, packSizeHint, stateParagraphs } from '../../src/ui/logic/projectView';

const dec = (date: string): DecisionLogEntry => ({ date, text: date, sourceNote: 'n', analysisId: null });
const act = (id: string, due: string | null): ActionItem => ({
  id,
  task: id,
  owner: null,
  ownerInferred: false,
  due,
  done: false,
  doneDate: null,
  timestamps: [],
  sourceNote: null,
  resolvedIn: null,
  history: [],
});

describe('groupDecisionsByMonth', () => {
  it('groups across years keeping the order', () => {
    const g = groupDecisionsByMonth([dec('2027-01-02'), dec('2026-12-31'), dec('2026-12-01'), dec('2026-11-30')]);
    expect(g.map((x) => x.label)).toEqual(['2027년 1월', '2026년 12월', '2026년 11월']);
    expect(g[1].items.map((i) => i.date)).toEqual(['2026-12-31', '2026-12-01']);
  });
  it('puts undated last', () => {
    expect(groupDecisionsByMonth([dec('?'), dec('2026-11-30')]).map((x) => x.label)).toEqual(['2026년 11월', '날짜 없음']);
  });
});

describe('actionGroups', () => {
  it('splits at the 7-day edge', () => {
    const g = actionGroups([act('a', '2026-11-29'), act('b', '2026-11-30'), act('c', '2026-12-07'), act('d', '2026-12-08'), act('e', null)], '2026-11-30');
    expect(g.overdue.map((x) => x.id)).toEqual(['a']);
    expect(g.dueSoon.map((x) => x.id)).toEqual(['b', 'c']);
    expect(g.rest.map((x) => x.id)).toEqual(['d', 'e']);
  });
  it('crosses month ends', () => {
    expect(actionGroups([act('a', '2027-01-04')], '2026-12-28').dueSoon).toHaveLength(1);
  });
});

describe('text helpers', () => {
  it('stateParagraphs', () => {
    expect(stateParagraphs('')).toEqual([]);
    expect(stateParagraphs('a\nb\n\n\nc ')).toEqual(['a\nb', 'c']);
  });
  it('packCopiedText uses a thousands separator', () => {
    expect(packCopiedText(12345)).toBe('맥락 팩을 복사했습니다 (12,345자). ChatGPT/Claude 대화 첫머리에 붙여넣으세요.');
  });
  it('packSizeHint', () => {
    expect(packSizeHint(800)).toBe('800자');
    expect(packSizeHint(12345)).toBe('약 12.3k자');
  });
});
