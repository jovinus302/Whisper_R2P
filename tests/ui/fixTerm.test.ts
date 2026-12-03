import { describe, expect, it } from 'vitest';
import { defaultCategory, previewSentence, selectionFromTokens, suggestTerms, tokenize } from '../../src/ui/logic/fixTerm';
import { defaultChecked, filterEntries, groupEntries } from '../../src/ui/logic/glossaryView';
import { parseGlossary } from '../../src/glossary/model';
import type { TermFixPreview } from '../../src/app/termFix';

const P = (o: Partial<TermFixPreview> = {}): TermFixPreview => ({ transcript: 0, summary: 0, project: 0, title: null, total: 0, perRule: [], ...o });

describe('tokenize / selectionFromTokens', () => {
  const text = '오늘 알투피에서, hello World! 확인';
  const t = tokenize(text);
  it('keeps offsets', () => {
    expect(t.map((x) => x.text)).toEqual(['오늘', '알투피에서,', 'hello', 'World!', '확인']);
    for (const x of t) expect(text.slice(x.start, x.end)).toBe(x.text);
  });
  it('strips the particle and punctuation of the last token', () => {
    expect(selectionFromTokens(text, t, 1, 1)).toBe('알투피');
    expect(selectionFromTokens(text, t, 2, 3)).toBe('hello World');
    expect(selectionFromTokens(text, t, 3, 2)).toBe('hello World');
  });
  it('is empty out of range', () => {
    expect(selectionFromTokens(text, t, 0, 9)).toBe('');
  });
});

describe('suggestTerms', () => {
  const g = parseGlossary('## 용어\n- 알파프로젝트\n- 베타플로우\n- R2P (약어)\n');
  it('orders by similarity and caps', () => {
    const r = suggestTerms('알파프로젝', g.entries, [{ term: '알파 프로젝트', source: '프로젝트' }]);
    expect(r[0].term).toBe('알파프로젝트');
    expect(r.map((x) => x.term)).not.toContain('베타플로우');
    expect(suggestTerms('', g.entries, [])).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => ({ term: `알파프로젝트${i}`, source: '프로젝트' }));
    expect(suggestTerms('알파프로젝트', [], many).length).toBe(6);
  });
  it('does not suggest the same spelling', () => {
    expect(suggestTerms('R2P', g.entries, [])).toEqual([]);
  });
});

describe('defaultCategory', () => {
  it('person, acronym, none', () => {
    expect(defaultCategory('김하늘', ['김하늘'])).toBe('사람');
    expect(defaultCategory('R2P', [])).toBe('약어');
    expect(defaultCategory('베타플로우', [])).toBeNull();
  });
});

describe('previewSentence', () => {
  it('covers every branch', () => {
    expect(previewSentence(null, 'meeting', 'a', 'b')).toBe('');
    expect(previewSentence(P(), 'meeting', 'a', 'b')).toBe('이 회의에서는 고칠 곳을 찾지 못했습니다.');
    expect(previewSentence(P(), 'remember', 'a', 'b')).toBe('이 회의에서는 고칠 곳이 없습니다. 용어집에만 기억합니다.');
    expect(previewSentence(P({ total: 5, transcript: 3, summary: 2 }), 'meeting', 'a', 'b')).toBe('이 회의에서 전사 3곳, 요약 2곳을 고칩니다.');
    expect(previewSentence(P({ total: 4, transcript: 1, project: 2, title: 'x' }), 'remember', '알투피', 'R2P')).toBe(
      '이 회의에서 전사 1곳, 프로젝트 노트 2곳, 제목을 고칩니다. 용어집에 ‘알투피 → R2P’를 기억해 앞으로의 전사에도 씁니다.',
    );
  });
});

describe('glossaryView', () => {
  const g = parseGlossary('## 용어\n- R2P (약어) ← 알투피 — 회사 이름\n- 베타플로우 (제품)\n- 기타용어\n- 김하늘 (사람)\n');
  it('filters on term, variants and note', () => {
    expect(filterEntries(g, '').length).toBe(4);
    expect(filterEntries(g, '알투').map((e) => e.term)).toEqual(['R2P']);
    expect(filterEntries(g, '회사').map((e) => e.term)).toEqual(['R2P']);
    expect(filterEntries(g, 'zzz')).toEqual([]);
  });
  it('groups in the fixed order, uncategorised last', () => {
    expect(groupEntries(g.entries).map((x) => x.category)).toEqual(['제품', '사람', '약어', null]);
  });
  it('defaultChecked', () => {
    const base = { path: 'p', title: 't', date: 'd', reviewed: false, preview: P({ total: 1 }), skip: null };
    expect(defaultChecked(base)).toBe(true);
    expect(defaultChecked({ ...base, reviewed: true })).toBe(false);
    expect(defaultChecked({ ...base, skip: 'x' })).toBe(false);
  });
});
