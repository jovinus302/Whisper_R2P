import { describe, expect, it } from 'vitest';
import { compileRules, countTerms, replaceTerms, rulesFromGlossary, stripParticle } from '../../src/glossary/match';
import { parseGlossary, validateGlossaryTerm, validateGlossaryVariant } from '../../src/glossary/model';
import { formatTermFix, parseTermFix } from '../../src/glossary/rule';
import type { TermRule } from '../../src/glossary/rule';

function fix(rules: TermRule[], text: string, kind: 'plain' | 'markdown' = 'plain'): string {
  return replaceTerms(text, compileRules(rules), kind).text;
}

describe('replaceTerms: boundaries and particles', () => {
  const rule = [{ wrong: '알투피', right: 'R2P' }];
  it.each([
    ['알투피에서 봤다', 'R2P에서 봤다'],
    ['알투피는 좋다', 'R2P는 좋다'],
    ['알투피앱', '알투피앱'],
    ['신알투피', '신알투피'],
    ['알투피', 'R2P'],
    ['알투피, 알투피.', 'R2P, R2P.'],
  ])('알투피 -> R2P: %s', (input, expected) => {
    expect(fix(rule, input)).toBe(expected);
  });

  it.each([
    ['결재가 늦다', '결제가 늦다'],
    ['결재모듈', '결재모듈'],
    ['결재했다', '결제했다'],
    ['결재에서는 말했다', '결제에서는 말했다'],
  ])('결재 -> 결제: %s', (input, expected) => {
    expect(fix([{ wrong: '결재', right: '결제' }], input)).toBe(expected);
  });

  it.each([
    [{ wrong: '삼성', right: '엘지' }, '삼성은', '엘지는'],
    [{ wrong: '삼성', right: '엘지' }, '삼성이 간다', '엘지가 간다'],
    [{ wrong: '삼성', right: '엘지' }, '삼성을', '엘지를'],
    [{ wrong: '삼성', right: '엘지' }, '삼성과', '엘지와'],
    [{ wrong: '삼성', right: '엘지' }, '삼성으로', '엘지로'],
    [{ wrong: '결제', right: '결산' }, '결제로', '결산으로'],
    [{ wrong: '결제', right: '서울' }, '결제로', '서울로'],
    [{ wrong: '피앤지', right: 'P&G' }, '피앤지는', 'P&G는'],
  ])('allomorph %j: %s', (r, input, expected) => {
    expect(fix([r], input)).toBe(expected);
  });

  it('is case-insensitive for the wrong form, with Latin boundaries', () => {
    const r = [{ wrong: 'r2p', right: 'R2P' }];
    expect(fix(r, 'r2p팀')).toBe('R2P팀');
    expect(fix(r, 'R2p 회의')).toBe('R2P 회의');
    expect(fix(r, 'r2px')).toBe('r2px');
    expect(fix(r, 'R2P에서')).toBe('R2P에서');
  });

  it('treats whitespace runs flexibly', () => {
    const r = [{ wrong: '결제 모듈', right: '결제모듈' }];
    expect(fix(r, '결제  모듈 점검')).toBe('결제모듈 점검');
    expect(fix(r, '결제모듈 점검')).toBe('결제모듈 점검');
  });

  it('leaves text that is already right', () => {
    const r = [{ wrong: 'R2P', right: 'R2P 앱' }];
    expect(fix(r, 'R2P 앱 출시')).toBe('R2P 앱 출시');
    expect(fix(r, 'R2P 출시')).toBe('R2P 앱 출시');
  });

  it('applies longest first and does not chain', () => {
    expect(
      fix(
        [
          { wrong: '알투', right: 'A' },
          { wrong: '알투피', right: 'R2P' },
        ],
        '알투피',
      ),
    ).toBe('R2P');
    expect(
      fix(
        [
          { wrong: '가나', right: '다라' },
          { wrong: '다라', right: '마바' },
        ],
        '가나 다라',
      ),
    ).toBe('다라 마바');
  });

  it('drops invalid rules', () => {
    const c = compileRules([
      { wrong: '가', right: '나다' },
      { wrong: '화자1', right: '김하늘' },
      { wrong: '알투피', right: '' },
      { wrong: '알투피', right: 'R2P' },
      { wrong: '알 투피', right: 'XXX' },
    ]);
    expect(c.rules).toEqual([{ wrong: '알투피', right: 'R2P' }]);
  });
});

describe('replaceTerms: markdown protection', () => {
  const r = [{ wrong: '알투피', right: 'R2P' }];
  it.each([
    '[[알투피]]',
    '`알투피`',
    '<!-- r2p:meta {"x":"알투피"} -->',
    '**알투피**: 말',
    '- **알투피**: 말',
    'https://example.com/알투피',
  ])('keeps %s', (s) => {
    expect(fix(r, s, 'markdown')).toBe(s);
  });

  it('only changes the task word in an action line', () => {
    const line = '- [ ] 알투피 정리 — [[김철수]] ^a-20261203-1400-1';
    expect(fix(r, line, 'markdown')).toBe('- [ ] R2P 정리 — [[김철수]] ^a-20261203-1400-1');
  });

  it('plain kind only protects URLs', () => {
    expect(fix(r, '**알투피**: 말', 'plain')).toBe('**R2P**: 말');
    expect(fix(r, '[[알투피]] https://a.b/알투피 알투피', 'plain')).toBe('[[R2P]] https://a.b/알투피 R2P');
  });
});

describe('counts', () => {
  it('count, perRule and countTerms agree; zero returns the same string', () => {
    const c = compileRules([
      { wrong: '알투피', right: 'R2P' },
      { wrong: '결재', right: '결제' },
    ]);
    const text = '알투피 결재 알투피';
    const r = replaceTerms(text, c, 'plain');
    expect(r.count).toBe(3);
    expect(r.perRule).toEqual(countTerms(text, c, 'plain'));
    expect(r.perRule.reduce((a, b) => a + b, 0)).toBe(3);
    const same = '아무 상관 없음';
    expect(replaceTerms(same, c, 'plain').text).toBe(same);
    const dec = '알투피'.normalize('NFD').replace('알투피'.normalize('NFD'), '쓸모없음'.normalize('NFD'));
    expect(replaceTerms(dec, c, 'plain').text).toBe(dec);
  });
});

describe('stripParticle', () => {
  it.each([
    ['알투피에서', '알투피'],
    ['결제는,', '결제'],
    ['가나', '가나'],
    ['R2P에서', 'R2P'],
    ['"결제를"', '결제'],
    ['프로젝트', '프로젝트'],
  ])('%s -> %s', (a, b) => {
    expect(stripParticle(a)).toBe(b);
  });
});

describe('term fix text', () => {
  it('round-trips and accepts ->', () => {
    const r = { wrong: '알투피', right: 'R2P' };
    expect(formatTermFix(r)).toBe('알투피 → R2P');
    expect(parseTermFix(formatTermFix(r))).toEqual(r);
    expect(parseTermFix('알투피 -> R2P')).toEqual(r);
    expect(parseTermFix('알투피')).toBeNull();
  });
});

describe('rulesFromGlossary', () => {
  it('skips variants that are other terms and keeps the first owner', () => {
    const g = parseGlossary(['- A ← 에이에이, 비이비', '- B ← 에이에이', '- C ← A', '- 비이비'].join('\n'));
    const rules = rulesFromGlossary(g);
    expect(rules).toEqual([{ wrong: '에이에이', right: 'A' }]);
    expect(rulesFromGlossary(parseGlossary('- R2P ← 알투피, 아르투피'))).toEqual([
      { wrong: '알투피', right: 'R2P' },
      { wrong: '아르투피', right: 'R2P' },
    ]);
  });
});

describe('performance', () => {
  it('handles 200,000 chars with 50 rules quickly', () => {
    const rules: TermRule[] = [];
    for (let i = 0; i < 50; i++) rules.push({ wrong: `틀린말${i}번`, right: `바른말${i}번` });
    const chunk = '오늘 회의에서 알투피 이야기와 틀린말7번이 나왔고 결제 모듈을 봤다. ';
    const text = chunk.repeat(Math.ceil(200_000 / chunk.length));
    const c = compileRules(rules);
    const t0 = performance.now();
    const r = replaceTerms(text, c, 'markdown');
    const dt = performance.now() - t0;
    expect(r.count).toBeGreaterThan(0);
    expect(dt).toBeLessThan(300);
  });
});

describe('replaceTerms: already-right check with surrounding text (M9)', () => {
  const rule = [{ wrong: '미팅노트', right: 'R2P 미팅노트' }];
  it.each([
    ['R2P미팅노트', 'R2P미팅노트'],
    ['r2p 미팅노트', 'r2p 미팅노트'],
    ['R2P  미팅노트', 'R2P  미팅노트'],
    ['R2P 미팅노트', 'R2P 미팅노트'],
    ['미팅노트', 'R2P 미팅노트'],
    ['오늘 미팅노트 확인', '오늘 R2P 미팅노트 확인'],
  ])('%s', (input, expected) => {
    expect(fix(rule, input)).toBe(expected);
  });

  it('a case-only rule still works', () => {
    expect(fix([{ wrong: 'r2p', right: 'R2P' }], 'r2p 와 R2P')).toBe('R2P 와 R2P');
  });

  it('checks the text after the match too', () => {
    const r = [{ wrong: '노트', right: '노트 앱' }];
    expect(fix(r, '노트  앱 열기')).toBe('노트  앱 열기');
    expect(fix(r, '노트 열기')).toBe('노트 앱 열기');
  });
});

describe('replaceTerms: multi-word variants and unsafe rules (F1, F3)', () => {
  it('a multi-word variant does not match across a line break', () => {
    const r = [{ wrong: '알 투피', right: 'R2P' }];
    expect(fix(r, '알\n투피')).toBe('알\n투피');
    expect(fix(r, '알 투피')).toBe('R2P');
    expect(fix(r, '알투피')).toBe('R2P');
  });

  it.each(['A <!-- x', 'x --> y', 'a^b', 'a`b', 'a\nb'])('drops a rule whose right form is %j', (right) => {
    expect(compileRules([{ wrong: '알투피', right }]).rules).toHaveLength(0);
  });
});

describe('arrows are rejected (F2, F3)', () => {
  it.each(['a->b', 'a→b'])('variant %s', (v) => {
    expect(validateGlossaryVariant(v, '용어')).not.toBeNull();
  });
  it.each(['a->b', 'a→b', 'a<!--b', 'a-->b', 'a^b', 'a`b'])('term %s', (t) => {
    expect(validateGlossaryTerm(t)).not.toBeNull();
  });
});
