import { describe, expect, it } from 'vitest';
import { buildDraft, defaultPartSpeakers, splitNoticeText, toggleCut } from '../../src/ui/logic/splitBlock';

describe('toggleCut', () => {
  it('adds, removes and sorts; piece 0 and out-of-range never cut', () => {
    expect(toggleCut([], 2, 5)).toEqual([2]);
    expect(toggleCut([2], 1, 5)).toEqual([1, 2]);
    expect(toggleCut([1, 2], 2, 5)).toEqual([1]);
    expect(toggleCut([2], 0, 5)).toEqual([2]);
    expect(toggleCut([2], 5, 5)).toEqual([2]);
  });
});

describe('defaultPartSpeakers', () => {
  it('alternates the neighbour and the original', () => {
    expect(defaultPartSpeakers('화자 1', '화자 2', 4)).toEqual(['화자 1', '화자 2', '화자 1', '화자 2']);
  });
});

describe('buildDraft', () => {
  const text = '알파 일정입니다. 베타 일정입니다. 네 알겠습니다.';
  const base = { text, startSec: 100, endSec: 160, label: '화자 1', other: '화자 2', chosen: new Map<number, string>() };

  it('one cut: two parts, picked speaker wins over the default, start inside the block', () => {
    const d = buildDraft({ ...base, cuts: [2], chosen: new Map([[2, '김하늘']]) });
    expect(d.parts.map((p) => p.speaker)).toEqual(['화자 1', '김하늘']);
    expect(d.parts.map((p) => p.lines)).toEqual([['알파 일정입니다. 베타 일정입니다.'], ['네 알겠습니다.']]);
    expect(d.starts[0]).toBe(100);
    expect(d.starts[1]!).toBeGreaterThan(100);
    expect(d.starts[1]!).toBeLessThan(160);
  });

  it('two cuts use the defaults and drop invalid cuts', () => {
    const d = buildDraft({ ...base, cuts: [2, 1, 1, 9] });
    expect(d.cuts).toEqual([1, 2]);
    expect(d.parts.map((p) => p.speaker)).toEqual(['화자 1', '화자 2', '화자 1']);
    expect(d.starts[2]!).toBeGreaterThan(d.starts[1]!);
  });

  it('marks starts unknown when the block is too short', () => {
    const d = buildDraft({ ...base, endSec: 101, cuts: [1, 2] });
    expect(d.starts).toEqual([null, null, null]);
  });
});

describe('splitNoticeText', () => {
  it('names the new speakers only when they changed', () => {
    const r = { starts: [0, 5], speakersChanged: true, peopleCreated: [], warnings: [] };
    expect(splitNoticeText('화자 1', r, ['화자 1', '김하늘'])).toContain('‘김하늘’');
    expect(splitNoticeText('화자 1', { ...r, speakersChanged: false }, ['화자 1', '화자 1'])).toBe('‘화자 1’의 발언을 2개로 나눴습니다.');
  });
});

describe('buildDraft with initial cuts and speakers (as the pre-selected modal seeds them)', () => {
  it('uses the seeded cut and its speaker', () => {
    const text = '알파 일정입니다. 베타 일정입니다. 네 알겠습니다.';
    const d = buildDraft({ text, startSec: 100, endSec: 160, label: '화자 1', other: '화자 2', cuts: [2], chosen: new Map([[2, '이도윤']]) });
    expect(d.cuts).toEqual([2]);
    expect(d.parts.map((p) => p.speaker)).toEqual(['화자 1', '이도윤']);
  });
});
