import { describe, expect, it } from 'vitest';
import {
  actionIdPrefix,
  maxActionIndex,
  newAction,
  parseActionLine,
  parseActionList,
  renderActionLine,
  renderActionList,
  shouldLinkOwner,
} from '../../src/vault/actions';
import type { ActionItem } from '../../src/vault/model';

const full = (over: Partial<ActionItem> = {}): ActionItem =>
  newAction({
    id: 'a-20261130-1400-1',
    task: '견적서 보내기',
    owner: '김하늘',
    ownerInferred: true,
    due: '2026-12-05',
    done: true,
    doneDate: '2026-12-06',
    timestamps: [720, 4000],
    sourceNote: '2026-11-30 1400 주간회의',
    resolvedIn: '2026-12-07 1000 후속회의',
    ...over,
  });

describe('renderActionLine', () => {
  it('renders every part in grammar order', () => {
    expect(renderActionLine(full(), { withTimestamps: true, withProvenance: true })).toBe(
      '- [x] 견적서 보내기 (00:12:00, 01:06:40) — [[김하늘]] (추정) (출처 [[2026-11-30 1400 주간회의]], 해결 [[2026-12-07 1000 후속회의]]) 📅 2026-12-05 ✅ 2026-12-06 ^a-20261130-1400-1',
    );
  });
  it('omits optional parts', () => {
    const item = newAction({ id: 'x-1', task: '정리' });
    expect(renderActionLine(item, { withTimestamps: true, withProvenance: true })).toBe('- [ ] 정리 ^x-1');
  });
  it('does not link speaker labels', () => {
    const item = newAction({ id: 'x-1', task: '정리', owner: '화자1' });
    expect(renderActionLine(item, { withTimestamps: false, withProvenance: false })).toBe('- [ ] 정리 — 화자1 ^x-1');
    expect(shouldLinkOwner('화자1')).toBe(false);
    expect(shouldLinkOwner('Speaker 2')).toBe(false);
    expect(shouldLinkOwner('김하늘')).toBe(true);
  });
  it('writes the done date only when done', () => {
    const item = newAction({ id: 'x-1', task: 't', done: false, doneDate: '2026-12-06' });
    expect(renderActionLine(item, { withTimestamps: false, withProvenance: false })).toBe('- [ ] t ^x-1');
  });
  it('normalises a task containing an em dash separator', () => {
    const item = newAction({ id: 'x-1', task: '가 — 나', owner: '이바다' });
    const line = renderActionLine(item, { withTimestamps: false, withProvenance: false });
    expect(line).toBe('- [ ] 가 - 나 — [[이바다]] ^x-1');
    expect(parseActionLine(line)?.task).toBe('가 - 나');
  });
});

describe('parseActionLine round trip', () => {
  const optsAll = { withTimestamps: true, withProvenance: true };
  const variants: Array<[string, Partial<ActionItem>]> = [
    ['all parts', {}],
    ['no timestamps', { timestamps: [] }],
    ['label owner', { owner: '화자2', ownerInferred: false }],
    ['linked owner not inferred', { ownerInferred: false }],
    ['no owner', { owner: null, ownerInferred: false }],
    ['provenance without resolution', { resolvedIn: null, done: false, doneDate: null }],
    ['no provenance', { sourceNote: null, resolvedIn: null }],
    ['no due', { due: null }],
    ['open', { done: false, doneDate: null }],
    ['done without date', { done: true, doneDate: null }],
  ];
  for (const [label, over] of variants) {
    it(label, () => {
      const item = full(over);
      const line = renderActionLine(item, optsAll);
      expect(parseActionLine(line)).toEqual(item);
    });
  }
  it('returns null for lines without a block id or checkbox', () => {
    expect(parseActionLine('- [ ] 아이디 없음')).toBeNull();
    expect(parseActionLine('그냥 문장 ^a-1')).toBeNull();
  });
  it('accepts uppercase X and aliased owner links', () => {
    const item = parseActionLine('- [X] 작업 — [[김하늘|하늘]] ^id-1');
    expect(item?.done).toBe(true);
    expect(item?.owner).toBe('김하늘');
  });
});

describe('action lists', () => {
  const opts = { withTimestamps: false, withProvenance: true };
  it('keeps raw lines in place and parses history sub-lines', () => {
    const content = [
      '- [ ] 첫째 (출처 [[노트]]) ^a-1',
      '    - 2026-12-01 변경 전: 이전 문장 ([[노트2]])',
      '    - 2026-12-02 메모',
      '사용자가 적은 줄',
      '',
      '- [x] 둘째 ✅ 2026-12-03 ^a-2',
    ].join('\n');
    const lines = parseActionList(content);
    expect(lines.map((l) => l.kind)).toEqual(['item', 'raw', 'raw', 'item']);
    const first = lines[0];
    expect(first.kind === 'item' && first.item.history).toEqual(['2026-12-01 변경 전: 이전 문장 ([[노트2]])', '2026-12-02 메모']);
    expect(renderActionList(lines, opts)).toBe(content);
  });
  it('handles an empty block', () => {
    expect(parseActionList('')).toEqual([]);
    expect(renderActionList([], opts)).toBe('');
  });
});

describe('block ids', () => {
  it('builds prefixes from meeting names', () => {
    expect(actionIdPrefix('2026-11-30 1400 주간회의')).toBe('a-20261130-1400');
    expect(actionIdPrefix('2026-11-30 주간회의')).toBe('a-20261130-0000');
    expect(actionIdPrefix('2026-11-30 1400 주간회의 (2)')).toBe('a-20261130-1400-k2');
    expect(actionIdPrefix('2026-11-30 1400 주간회의 (1)')).toBe('a-20261130-1400');
  });
  it('finds the highest used index only for that exact prefix', () => {
    const text = '- [ ] a ^a-20261130-1400-1\n- [ ] b ^a-20261130-1400-3\n- [ ] c ^a-20261130-1400-k2-9\n- [ ] d ^a-20261130-1500-7';
    expect(maxActionIndex(text, 'a-20261130-1400')).toBe(3);
    expect(maxActionIndex(text, 'a-20261130-1400-k2')).toBe(9);
    expect(maxActionIndex(text, 'a-20261130-0900')).toBe(0);
  });
  it('fills defaults in newAction', () => {
    const a = newAction({ task: 't' });
    expect(a).toEqual({
      id: '',
      task: 't',
      owner: null,
      ownerInferred: false,
      due: null,
      done: false,
      doneDate: null,
      timestamps: [],
      sourceNote: null,
      resolvedIn: null,
      history: [],
    });
  });
});
