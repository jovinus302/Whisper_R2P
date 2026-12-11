import { describe, expect, it } from 'vitest';
import { contextSpeakers, fallbackSpeaker, findQaCandidates, findQaCuts } from '../../src/transcript/qaSplit';
import type { Utterance } from '../../src/types';

const brief = (text: string) => findQaCuts(text).map((c) => ({ at: c.at, strength: c.strength }));

describe('findQaCuts', () => {
  it('a question with a name followed by "네, ..." is a strong cut with stable rule ids', () => {
    expect(brief('하늘님, 보고서 다 됐어요? 네, 어제 올렸습니다.')).toEqual([{ at: 1, strength: 'strong' }]);
    const c = findQaCuts('하늘님, 보고서 다 됐어요? 네, 어제 올렸습니다.')[0];
    expect(c.rules).toEqual(['q-mark', 'a-strong']);
  });

  it('two model lines (line boundary) upgrade a weak question to strong', () => {
    const c = findQaCuts('이거 언제까지 가능할까요\n네 금요일까지 하겠습니다.');
    expect(c).toHaveLength(1);
    expect(c[0].strength).toBe('strong');
    expect(c[0].flags).toContain('line-boundary');
  });

  it('weak: a question mark with a first-person opener; weak question + weak opener gives nothing', () => {
    expect(brief('이거 언제까지 가능할까요? 제가 금요일까지 할게요.')).toEqual([{ at: 1, strength: 'weak' }]);
    expect(brief('이거 언제까지 가능할까요 제가 금요일까지 할게요.')).toEqual([]);
  });

  it('rhetorical, quoted, reported and same-breath cases are not cut', () => {
    expect(brief('왜냐? 일정이 밀렸기 때문입니다.')).toEqual([]);
    expect(brief('그럼 문제가 뭐냐? 예산입니다.')).toEqual([]);
    expect(brief('“다 됐어요?” 하시더라고요.')).toEqual([]);
    expect(brief('다 됐냐고 물어보셨는데 아직요 라고 했습니다.')).toEqual([]);
    expect(brief('그렇죠? 그래서 다음 주에 다시 보겠습니다.')).toEqual([]);
  });

  it('a bare back-channel at the end is kept as a weak, short cut', () => {
    const c = findQaCuts('이 방향이 맞죠? 네.');
    expect(c).toHaveLength(1);
    expect(c[0].strength).toBe('weak');
    expect(c[0].short).toBe(true);
    expect(c[0].flags).toContain('answer-only-short');
  });

  it('A|B|A gives two cuts, never one at 0, ascending', () => {
    const cuts = findQaCuts('하늘님, 일정 괜찮으세요? 네, 괜찮습니다. 그럼 다음 주에 시작할까요? 네, 좋습니다 그렇게 하죠.');
    expect(cuts.map((c) => c.at)).toEqual([1, 3]);
    expect(cuts.every((c) => c.at >= 1)).toBe(true);
  });

  it('long unbroken text is chunked into pieces and still returns valid indices', () => {
    const long = Array.from({ length: 40 }, (_, i) => `단어${i}`).join(' ');
    expect(findQaCuts(`${long} 끝났나요? 네 끝났습니다.`).every((c) => c.at >= 1)).toBe(true);
  });
});

const u = (startSec: number, speaker: string | null, text: string): Utterance => ({ startSec, speaker, text });

describe('findQaCandidates', () => {
  it('skips blocks without a speaker', () => {
    const utts = [u(0, null, '하늘님, 다 됐어요? 네, 됐습니다.'), u(10, '김하늘', '하늘님, 다 됐어요? 네, 됐습니다.'), u(20, '김하늘', '그냥 말합니다.')];
    expect(findQaCandidates(utts).map((c) => c.index)).toEqual([1]);
  });
});

describe('contextSpeakers', () => {
  const utts = [u(0, '이도윤', 'a'), u(30, '박서준', 'b'), u(60, '김하늘', 'c'), u(90, '이도윤', 'd'), u(400, '최구름', 'e')];
  it('assigns tokens in order of first appearance and tracks prev/next', () => {
    const c = contextSpeakers(utts, 2);
    expect([...c.tokens]).toEqual([['S1', '이도윤'], ['S2', '박서준']]);
    expect(c.prev).toBe('박서준');
    expect(c.next).toBe('이도윤');
  });
  it('ignores blocks further than 180 s', () => {
    const c = contextSpeakers(utts, 3);
    expect([...c.tokens.values()]).not.toContain('최구름');
  });
});

describe('fallbackSpeaker', () => {
  it('equal -> it; else prev ?? next ?? null', () => {
    expect(fallbackSpeaker('A', 'A')).toBe('A');
    expect(fallbackSpeaker('A', 'B')).toBe('A');
    expect(fallbackSpeaker(null, 'B')).toBe('B');
    expect(fallbackSpeaker(null, null)).toBeNull();
  });
});
