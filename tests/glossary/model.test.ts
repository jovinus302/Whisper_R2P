import { describe, expect, it } from 'vitest';
import {
  GLOSSARY_TEMPLATE,
  parseGlossary,
  parseGlossaryLine,
  removeGlossaryEntry,
  renderGlossaryLine,
  stripConflictMarkers,
  termKey,
  upsertGlossaryEntry,
  validateGlossaryTerm,
  validateGlossaryVariant,
} from '../../src/glossary/model';

describe('parseGlossaryLine', () => {
  it('parses every optional part', () => {
    expect(parseGlossaryLine('- R2P (약어) ← 알투피, 아르투피 — 회의 앱')).toEqual({
      term: 'R2P',
      category: '약어',
      variants: ['알투피', '아르투피'],
      note: '회의 앱',
    });
    expect(parseGlossaryLine('- 알파')).toEqual({ term: '알파', category: null, variants: [], note: null });
    expect(parseGlossaryLine('* 알파 — 메모만')).toEqual({ term: '알파', category: null, variants: [], note: '메모만' });
    expect(parseGlossaryLine('- 알파 -- 메모')?.note).toBe('메모');
  });

  it('handles links, bold, parentheses and arrows', () => {
    expect(parseGlossaryLine('- [[R2P]] ← 알투피')?.term).toBe('R2P');
    expect(parseGlossaryLine('- [[a|R2P]]')?.term).toBe('a');
    expect(parseGlossaryLine('- **R2P** ← 알투피')?.term).toBe('R2P');
    expect(parseGlossaryLine('- 삼성(주) ← 삼선')).toMatchObject({ term: '삼성(주)', category: null });
    expect(parseGlossaryLine('- 베타플로우（제품） ← 베타 플로')).toMatchObject({ term: '베타플로우', category: '제품' });
    expect(parseGlossaryLine('- R2P <- 알투피, 알 투피, 아르투피')?.variants).toEqual(['알투피', '아르투피']);
    expect(parseGlossaryLine('- R2P ← 알투피，아르투피、알투 피;알투프')?.variants).toEqual(['알투피', '아르투피', '알투프']);
  });

  it('accepts CRLF and checkboxes, rejects non-list lines', () => {
    expect(parseGlossaryLine('- R2P ← 알투피\r')?.variants).toEqual(['알투피']);
    expect(parseGlossaryLine('- [ ] X')?.term).toBe('X');
    expect(parseGlossaryLine('plain text')).toBeNull();
    expect(parseGlossaryLine('    - indented too far')).toBeNull();
    expect(parseGlossaryLine('- ')).toBeNull();
    expect(parseGlossaryLine('- !!!')).toBeNull();
  });

  it('round-trips render -> parse', () => {
    const shapes = [
      { term: 'R2P', category: null, variants: [], note: null },
      { term: 'R2P', category: '약어' as const, variants: [], note: null },
      { term: 'R2P', category: null, variants: ['알투피'], note: null },
      { term: 'R2P', category: null, variants: [], note: '메모' },
      { term: 'R2P', category: '제품' as const, variants: ['알투피', '아르투피'], note: null },
      { term: '삼성(주)', category: '과제' as const, variants: ['삼선'], note: '메모 있음' },
    ];
    for (const e of shapes) expect(parseGlossaryLine(renderGlossaryLine(e))).toEqual(e);
  });
});

describe('parseGlossary', () => {
  it('skips frontmatter, fences and comments', () => {
    const text = [
      '---',
      'type: glossary',
      '- 프론트: 값',
      '---',
      '# 용어집',
      '```',
      '- 코드 ← 코오드',
      '```',
      '<!--',
      '- 주석 ← 주서억',
      '-->',
      '<!-- - 한줄주석 ← 한줄 -->',
      '## 용어',
      '- R2P ← 알투피',
    ].join('\n');
    const g = parseGlossary(text);
    expect(g.entries.map((e) => e.term)).toEqual(['R2P']);
    expect(g.entries[0].lines).toEqual([13]);
  });

  it('merges duplicates and counts them', () => {
    const g = parseGlossary(['- R2P ← 알투피', '- r2p (약어) ← 아르투피, 알투피 — 메모', '- 알파'].join('\n'));
    expect(g.entries).toHaveLength(2);
    expect(g.entries[0]).toMatchObject({ term: 'R2P', category: '약어', variants: ['알투피', '아르투피'], note: '메모', lines: [0, 1] });
    expect(g.duplicateLines).toBe(1);
  });

  it('reads through a conflict block', () => {
    const g = parseGlossary(['<<<<<<< HEAD', '- A ← 에이', '=======', '- B ← 비이', '>>>>>>> origin'].join('\n'));
    expect(g.conflictMarkers).toBe(true);
    expect(g.entries.map((e) => e.term)).toEqual(['A', 'B']);
  });

  it('warns about shared variants and variants that are terms', () => {
    const g = parseGlossary(['- A ← 에이에이', '- B ← 에이에이', '- C ← A'].join('\n'));
    expect(g.warnings).toContain('‘에이에이’가 ‘A’와 ‘B’ 두 용어의 틀린 표기로 적혀 있습니다.');
    expect(g.warnings).toContain('‘A’는 다른 용어의 바른 표기라 자동 교정에서 뺍니다.');
  });

  it('keeps termKey semantics', () => {
    expect(termKey('[[R2P|x]]')).toBe(termKey('R2P'));
    expect(termKey('**R 2 p**')).toBe('r2p');
  });
});

describe('upsertGlossaryEntry', () => {
  it('starts from the template when there is no note', () => {
    const r = upsertGlossaryEntry(null, { term: 'R2P', variants: ['알투피'] }, 'merge');
    expect(r.changed).toBe(true);
    expect(r.text.startsWith(GLOSSARY_TEMPLATE)).toBe(true);
    expect(r.text.endsWith('## 용어\n\n- R2P ← 알투피')).toBe(false);
    expect(parseGlossary(r.text).entries).toHaveLength(1);
    expect(r.text).toContain('## 용어\n\n- R2P ← 알투피\n');
    expect(upsertGlossaryEntry('', { term: 'X' }, 'merge').text).toContain('- X');
  });

  it('inserts at the Korean sorted position', () => {
    let t = upsertGlossaryEntry(null, { term: '다라' }, 'merge').text;
    t = upsertGlossaryEntry(t, { term: '가나' }, 'merge').text;
    t = upsertGlossaryEntry(t, { term: '마바' }, 'merge').text;
    t = upsertGlossaryEntry(t, { term: '나다' }, 'merge').text;
    expect(parseGlossary(t).entries.map((e) => e.term)).toEqual(['가나', '나다', '다라', '마바']);
  });

  it('adds a missing ## 용어 heading', () => {
    const r = upsertGlossaryEntry('# 내 노트\n\n본문\n', { term: 'R2P' }, 'merge');
    expect(r.text).toBe('# 내 노트\n\n본문\n\n## 용어\n\n- R2P\n');
  });

  it('inserts before the next heading when the section is last-sorted', () => {
    const t = '## 용어\n\n- 가나\n\n## 기타\n\n내용\n';
    const r = upsertGlossaryEntry(t, { term: '하하' }, 'merge');
    expect(r.text).toBe('## 용어\n\n- 가나\n- 하하\n\n## 기타\n\n내용\n');
  });

  it('merges a variant once and is idempotent', () => {
    const t0 = '## 용어\n\n- R2P (약어) ← 알투피\n';
    const a = upsertGlossaryEntry(t0, { term: 'R2P', variants: ['아르투피'] }, 'merge');
    expect(a.text).toBe('## 용어\n\n- R2P (약어) ← 알투피, 아르투피\n');
    const b = upsertGlossaryEntry(a.text, { term: 'R2P', variants: ['아르투피'] }, 'merge');
    expect(b.changed).toBe(false);
    expect(b.text).toBe(a.text);
  });

  it('replaces fields and renames with oldTerm', () => {
    const t0 = '## 용어\n\n- 가나 ← 가라\n- 나다\n';
    const r = upsertGlossaryEntry(t0, { term: '가나다', category: '제품', variants: ['가라라'], note: null }, 'replace', '가나');
    expect(r.text).toBe('## 용어\n\n- 가나다 (제품) ← 가라라\n- 나다\n');
    const clear = upsertGlossaryEntry('## 용어\n- A (약어) ← 에이에 — 메모\n', { term: 'A', category: null, note: null }, 'replace');
    expect(clear.text).toBe('## 용어\n- A ← 에이에\n');
    const keep = upsertGlossaryEntry('## 용어\n- A (약어) ← 에이에 — 메모\n', { term: 'A', variants: [] }, 'replace');
    expect(keep.text).toBe('## 용어\n- A (약어) — 메모\n');
  });

  it('moves a variant registered under another term', () => {
    const t0 = '## 용어\n\n- A ← 에이에이, 에이\n- B\n';
    const r = upsertGlossaryEntry(t0, { term: 'B', variants: ['에이에이'] }, 'merge');
    expect(r.moved).toEqual([{ variant: '에이에이', from: 'A' }]);
    expect(r.text).toBe('## 용어\n\n- A ← 에이\n- B ← 에이에이\n');
  });

  it('collapses duplicates when the entry is edited', () => {
    const t0 = '## 용어\n- R2P ← 알투피\n- 알파\n- r2p ← 아르투피\n';
    const r = upsertGlossaryEntry(t0, { term: 'R2P', variants: ['알투'] }, 'merge');
    expect(r.text).toBe('## 용어\n- R2P ← 알투피, 아르투피, 알투\n- 알파\n');
  });

  it('keeps unknown lines and untouched lines byte-identical, and CRLF', () => {
    const t0 = '# 제목\r\n\r\n## 용어\r\n\r\n자유 문장입니다.\r\n- 가나 ← 가라\r\n    - 들여쓴 줄\r\n- 다라\r\n';
    const r = upsertGlossaryEntry(t0, { term: '나다' }, 'merge');
    expect(r.text).toBe('# 제목\r\n\r\n## 용어\r\n\r\n자유 문장입니다.\r\n- 가나 ← 가라\r\n    - 들여쓴 줄\r\n- 나다\r\n- 다라\r\n');
    expect(r.text.replace(/\r\n/g, '')).not.toContain('\n');
  });
});

describe('remove / strip', () => {
  it('removes every line of the entry and nothing else', () => {
    const t = '## 용어\n- R2P ← a가\n- 알파\n- r2p ← b나\n\n끝\n';
    const r = removeGlossaryEntry(t, 'R2P');
    expect(r.changed).toBe(true);
    expect(r.text).toBe('## 용어\n- 알파\n\n끝\n');
    expect(removeGlossaryEntry(t, '없음').changed).toBe(false);
  });

  it('strips only conflict markers', () => {
    const t = '<<<<<<< HEAD\n- A\n=======\n- B\n>>>>>>> x\n본문 =======\n';
    const r = stripConflictMarkers(t);
    expect(r.text).toBe('- A\n- B\n본문 =======\n');
    expect(r.changed).toBe(true);
    expect(stripConflictMarkers('- A\n').changed).toBe(false);
  });
});

describe('validation messages', () => {
  it('validates terms', () => {
    expect(validateGlossaryTerm(' ')).toBe('바른 표기를 입력해 주세요.');
    expect(validateGlossaryTerm('가'.repeat(61))).toBe('바른 표기는 60자까지입니다.');
    for (const bad of ['a\nb', 'a ← b', 'a <- b', 'a — b', 'a,b', '[[a]]', 'a|b']) {
      expect(validateGlossaryTerm(bad)).toBe('바른 표기에 쓸 수 없는 문자가 있습니다.');
    }
    expect(validateGlossaryTerm('R2P')).toBeNull();
  });

  it('validates variants', () => {
    expect(validateGlossaryVariant('가', 'R2P')).toBe('틀린 표기는 두 글자 이상이어야 합니다.');
    expect(validateGlossaryVariant('r 2 p', 'R2P')).toBe('틀린 표기와 바른 표기가 같습니다.');
    expect(validateGlossaryVariant('화자1', 'R2P')).toBe('화자 이름표(화자1 등)는 용어로 고칠 수 없습니다.');
    expect(validateGlossaryVariant('알투,피', 'R2P')).toBe('틀린 표기에 쓸 수 없는 문자가 있습니다.');
    expect(validateGlossaryVariant('알투피', 'R2P')).toBeNull();
  });
});
