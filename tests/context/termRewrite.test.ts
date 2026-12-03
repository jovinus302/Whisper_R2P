import { describe, expect, it } from 'vitest';
import { compileRules } from '../../src/glossary/match';
import { rewriteTermsInCanonical, rewriteTermsInProject } from '../../src/context/termRewrite';

const C = compileRules([{ wrong: '알투피', right: 'R2P' }]);
const P = 'R2P/Meetings/a.md';
const note = (body: string, meta = 'meta 알투피') =>
  `---\ntitle: x\n---\n<!-- r2p:begin canonical -->\n${meta}\n${body}\n<!-- r2p:end canonical -->\n`;

describe('rewriteTermsInCanonical', () => {
  it('returns unchanged text without a block', () => {
    const t = '알투피 본문';
    expect(rewriteTermsInCanonical(t, P, C)).toEqual({ text: t, count: 0, warning: null });
  });

  it('leaves the meta line and wikilinks alone', () => {
    const r = rewriteTermsInCanonical(note('알투피 요약 [[알투피 노트]]'), P, C);
    expect(r.text).toContain('meta 알투피');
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

describe('rewriteTermsInProject', () => {
  it('changes nothing in a note without managed blocks', () => {
    const t = '# 알파\n알투피 메모\n';
    expect(rewriteTermsInProject(t, 'R2P/Projects/알파/알파.md', '회의', C)).toEqual({ text: t, count: 0 });
  });
});
