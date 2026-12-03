import { describe, expect, it } from 'vitest';
import { compileRules } from '../../src/glossary/match';
import { rewriteTermsInCanonical, rewriteTermsInProject } from '../../src/context/termRewrite';

const C = compileRules([{ wrong: '알투피', right: 'R2P' }]);
const P = 'R2P/Meetings/a.md';
const note = (body: string, meta = 'meta 알투피') =>
  `---\ntitle: x\n---\n<!-- r2p:begin canonical -->\n${meta}\n> [!abstract] 정리본 알투피\n\n${body}\n<!-- r2p:end canonical -->\n`;

describe('rewriteTermsInCanonical', () => {
  it('returns unchanged text without a block', () => {
    const t = '알투피 본문';
    expect(rewriteTermsInCanonical(t, P, C)).toMatchObject({ text: t, count: 0, warning: null });
  });

  it('leaves the meta line and wikilinks alone', () => {
    const r = rewriteTermsInCanonical(note('알투피 요약 [[알투피 노트]]'), P, C);
    expect(r.text).toContain('meta 알투피');
    expect(r.text).toContain('정리본 알투피');
    expect(r.text).toContain('[[알투피 노트]]');
    expect(r.text).toContain('R2P 요약');
    expect(r.count).toBe(1);
    expect(r.warning).toBeNull();
  });

  it('a block holding only the meta line is untouched', () => {
    const t = `<!-- r2p:begin canonical -->\n알투피\n<!-- r2p:end canonical -->\n`;
    expect(rewriteTermsInCanonical(t, P, C).count).toBe(0);
  });
});

describe('rewriteTermsInCanonical: structure is protected (M8)', () => {
  const BODY = [
    '## 요약',
    '- 알투피 요약',
    '',
    '## 해석 주의',
    '- "알투피"가 아니라 "다른말"',
    '',
    '## 결정사항',
    '- 알투피 결정',
    '',
    '## 액션 아이템',
    '- 없음',
    '',
    '## 논의 내용',
    '- 없음',
    '',
    '## 미결 질문',
    '- 없음',
    '',
    '## 후속 / 다음 회의',
    '- 없음',
    '',
    '## 전사 보정',
    '- "알투피" → "다른말"',
  ].join('\n');
  const full = (header = '정리본 알투피'): string => {
    const meta = '<!-- r2p:meta {"v":1,"format":"structured","origin":{"kind":"pipeline","model":"m","at":"2026-11-30T14:30:00.000Z"}} -->';
    return `---\ntitle: x\n---\n<!-- r2p:begin canonical -->\n${meta}\n> [!abstract] ${header}\n\n${BODY}\n<!-- r2p:end canonical -->\n`;
  };

  it('edits item lines only, not the callout header, headings or the 해석 주의 / 전사 보정 sections', () => {
    const t = full();
    const r = rewriteTermsInCanonical(t, P, C);
    expect(r.warning).toBeNull();
    expect(r.count).toBe(2);
    expect(r.text).toContain('- R2P 요약');
    expect(r.text).toContain('- R2P 결정');
    expect(r.text).toContain('> [!abstract] 정리본 알투피');
    expect(r.text).toContain('- "알투피"가 아니라 "다른말"');
    expect(r.text).toContain('- "알투피" → "다른말"');
  });

  it('a variant that is a heading word does not rename an optional section', () => {
    const c = compileRules([{ wrong: '해석 주의', right: '해석 메모' }, { wrong: '전사 보정', right: '전사 메모' }]);
    const r = rewriteTermsInCanonical(full(), P, c);
    expect(r.text).toBe(full());
  });
});

describe('rewriteTermsInProject', () => {
  it('changes nothing in a note without managed blocks', () => {
    const t = '# 알파\n알투피 메모\n';
    expect(rewriteTermsInProject(t, 'R2P/Projects/알파/알파.md', '회의', C)).toMatchObject({ text: t, count: 0 });
  });
});
