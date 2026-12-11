import { describe, expect, it } from 'vitest';
import type { SplitSuggestion } from '../../src/app';
import { reviewRows, rowWithParts, speakersChanged, toSplitItems } from '../../src/ui/logic/qaSplit';

const s = (index: number, over: Partial<SplitSuggestion> = {}): SplitSuggestion => ({
  index,
  label: '화자 1',
  startSec: index * 30,
  text: '하늘님, 다 됐어요? 네, 됐습니다.',
  cuts: [1],
  speakers: ['화자 1', null],
  confidence: 'high',
  reason: '답',
  strength: 'strong',
  evidence: [],
  runId: 'r',
  pieceCount: 2,
  blockChars: 20,
  model: 'm',
  ...over,
});

describe('reviewRows', () => {
  it('gives each block with a new speaker its own fresh label in the existing style', () => {
    const rows = reviewRows([s(1), s(3)], ['화자 1', '화자 2']);
    expect(rows.map((r) => r.speakers)).toEqual([['화자 1', '화자 3'], ['화자 1', '화자 4']]);
  });

  it('one fresh label per block even with several new parts', () => {
    const rows = reviewRows([s(1, { text: '가나다? 네 맞습니다. 다음 질문인가요? 네 그렇습니다.', cuts: [1, 3], speakers: ['화자 1', null, '화자 1', null] })], ['화자 1']);
    expect(rows[0].speakers).toEqual(['화자 1', '화자 2', '화자 1', '화자 2']);
  });

  it('only high-confidence rows start ticked; parts keep the text', () => {
    const rows = reviewRows([s(1), s(2, { confidence: 'medium', speakers: ['화자 1', '이도윤'] })], ['화자 1']);
    expect(rows.map((r) => r.checked)).toEqual([true, false]);
    expect(rows[1].parts.map((p) => p.speaker)).toEqual(['화자 1', '이도윤']);
    expect(rows[1].parts.flatMap((p) => p.lines).join(' ')).toBe('하늘님, 다 됐어요? 네, 됐습니다.');
  });

  it('toSplitItems keeps only ticked rows; a hand-edited row is ticked and counts as a speaker change', () => {
    const rows = reviewRows([s(1), s(2, { confidence: 'medium' })], ['화자 1']);
    expect(toSplitItems(rows).map((x) => x.index)).toEqual([1]);
    const fixed = rowWithParts(rows[1], [{ speaker: '화자 1', lines: ['a'] }, { speaker: '박서준', lines: ['b'] }]);
    expect(fixed.checked).toBe(true);
    expect(speakersChanged(fixed)).toBe(true);
    expect(speakersChanged(rows[0])).toBe(false);
  });
});
