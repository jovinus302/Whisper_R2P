import { describe, expect, it } from 'vitest';
import { groupParts, interpolateStarts, partChars, partLines, splitPieces } from '../../src/transcript/splitBlock';

describe('splitPieces', () => {
  it('splits on sentence enders', () => {
    expect(splitPieces('안녕하세요. 오늘 회의를 시작합니다! 질문 있나요? 없으면 넘어갈게요…').map((p) => p.text)).toEqual([
      '안녕하세요.',
      '오늘 회의를 시작합니다!',
      '질문 있나요?',
      '없으면 넘어갈게요…',
    ]);
  });

  it('splits Korean text without punctuation at sentence endings', () => {
    const p = splitPieces('오늘 일정을 확인하겠습니다 네 알겠습니다 그럼 시작하죠 먼저 알파 일정이요 좋습니다');
    expect(p.map((x) => x.text)).toEqual(['오늘 일정을 확인하겠습니다', '네 알겠습니다', '그럼 시작하죠', '먼저 알파 일정이요', '좋습니다']);
  });

  it('keeps source lines apart and numbers them', () => {
    const p = splitPieces('첫째 줄입니다 둘째 문장입니다\n셋째 줄입니다');
    expect(p.map((x) => [x.line, x.text])).toEqual([
      [0, '첫째 줄입니다'],
      [0, '둘째 문장입니다'],
      [1, '셋째 줄입니다'],
    ]);
  });

  it('falls back to ~40 character whitespace chunks for a long run without breaks', () => {
    const words = Array.from({ length: 40 }, (_, i) => `단어${i}`).join(' ');
    const p = splitPieces(words);
    expect(p.length).toBeGreaterThan(3);
    expect(p.every((x) => Array.from(x.text).length < 60)).toBe(true);
    expect(p.map((x) => x.text).join(' ')).toBe(words);
  });

  it('cuts a long token without whitespace hard', () => {
    const p = splitPieces('가'.repeat(200));
    expect(p.map((x) => x.text).join('')).toBe('가'.repeat(200));
    expect(p.length).toBe(5);
  });

  it('returns nothing for blank text', () => {
    expect(splitPieces('  \n ')).toEqual([]);
  });
});

describe('groupParts / partLines', () => {
  const pieces = splitPieces('하나입니다. 둘입니다. 셋입니다.\n넷입니다. 다섯입니다.');
  it('groups by cut piece indices, ignoring invalid ones', () => {
    expect(groupParts(pieces, [2]).map((g) => g.length)).toEqual([2, 3]);
    expect(groupParts(pieces, [3, 1, 3, 0, 99]).map((g) => g.length)).toEqual([1, 2, 2]);
    expect(groupParts(pieces, []).length).toBe(1);
  });
  it('joins pieces of one source line and keeps lines apart', () => {
    const g = groupParts(pieces, [2]);
    expect(partLines(g[0])).toEqual(['하나입니다. 둘입니다.']);
    expect(partLines(g[1])).toEqual(['셋입니다.', '넷입니다. 다섯입니다.']);
    expect(partChars(g[0])).toBe(11);
  });
});

describe('interpolateStarts', () => {
  it('places later parts by character offset, first keeps the start', () => {
    expect(interpolateStarts(100, 140, [10, 30])).toEqual([100, 110]);
    expect(interpolateStarts(100, 140, [10, 10, 20])).toEqual([100, 110, 120]);
  });
  it('is strictly increasing even when offsets collide', () => {
    const s = interpolateStarts(10, 20, [1, 1, 1, 1, 996])!;
    for (let i = 1; i < s.length; i++) expect(s[i]).toBeGreaterThan(s[i - 1]);
    expect(s[s.length - 1]).toBeLessThanOrEqual(20);
  });
  it('estimates an unknown end from the text length', () => {
    const s = interpolateStarts(60, null, [50, 50])!;
    expect(s[0]).toBe(60);
    expect(s[1]).toBeGreaterThan(60);
  });
  it('refuses when the block is too short for that many parts', () => {
    expect(interpolateStarts(10, 11, [5, 5, 5])).toBeNull();
    expect(interpolateStarts(10, 12, [5, 5, 5])).toEqual([10, 11, 12]);
  });
  it('rounds fractional starts down for the first part', () => {
    expect(interpolateStarts(10.7, 30, [10, 10])![0]).toBe(10);
  });
});
