import { describe, expect, it } from 'vitest';
import { collapseBlankLines, extractSections, normalizeForCompare, normalizeText, stripObsidian, truncateChars } from '../../src/vault/markdown';

describe('text helpers', () => {
  it('normalizeText converts line endings and trims the end only', () => {
    expect(normalizeText('  앞공백\r\n둘째 줄 \r\n\r\n')).toBe('  앞공백\n둘째 줄');
    expect(normalizeText('a\rb')).toBe('a\nb');
  });
  it('normalizeForCompare ignores case, whitespace, punctuation and normalisation form', () => {
    expect(normalizeForCompare('베타 출시는 1월로, 확정!')).toBe(normalizeForCompare('베타출시는 1월로 확정'));
    expect(normalizeForCompare('ABC')).toBe('abc');
    expect(normalizeForCompare('가')).toBe(normalizeForCompare('가'));
  });
  it('collapseBlankLines keeps at most one blank line', () => {
    expect(collapseBlankLines('a\n\n\n\nb\n  \n\nc')).toBe('a\n\nb\n\nc');
  });
  it('truncateChars adds a marker only when cutting', () => {
    expect(truncateChars('abc', 5)).toBe('abc');
    expect(truncateChars('abcdef', 3)).toBe('abc\n…(이하 생략)');
    expect(truncateChars('abcdef', 3, '…')).toBe('abc…');
    expect(truncateChars('a😀b', 2, '')).toBe('a');
  });
});

describe('extractSections', () => {
  const md = [
    '## 요약',
    '- 하나',
    '',
    '## 해석 주의',
    '- 주의',
    '',
    '## 결정사항',
    '- 결정',
    '```',
    '## 코드 안의 제목',
    '```',
    '',
    '## 논의 내용',
    '### 소주제',
    '- 논의',
  ].join('\n');
  it('returns the requested sections in document order', () => {
    expect(extractSections(md, ['결정사항', '요약'])).toBe('## 요약\n- 하나\n\n## 결정사항\n- 결정\n```\n## 코드 안의 제목\n```');
  });
  it('includes sub-headings of a section and returns empty when nothing matches', () => {
    expect(extractSections(md, ['논의 내용'])).toBe('## 논의 내용\n### 소주제\n- 논의');
    expect(extractSections(md, ['없는 섹션'])).toBe('');
  });
});

describe('stripObsidian', () => {
  it('removes frontmatter', () => {
    expect(stripObsidian('---\ntype: meeting\n---\n# 제목\n본문')).toBe('# 제목\n본문');
  });
  it('removes marker lines and unescapes payload', () => {
    const md = [
      '<!-- r2p:begin canonical -->',
      '<!-- r2p:meta {"v":1} -->',
      '본문 <!-- r2p\\:end x --> 인용',
      '<!-- r2p:end canonical -->',
      '<!-- r2p:entry {"id":"a"} -->',
      '<!-- r2p:entry-end a -->',
    ].join('\n');
    expect(stripObsidian(md)).toBe('본문 <!-- r2p:end x --> 인용');
  });
  it('removes %% comments inline and multi-line', () => {
    expect(stripObsidian('앞 %%숨김%% 뒤\n%% 여러 줄\n숨김 %%\n끝')).toBe('앞  뒤\n끝');
  });
  it('rewrites embeds and wikilinks', () => {
    expect(stripObsidian('![[그림.png]] ![[폴더/문서.md|설명]] [[알파]] [[알파|프로젝트]] [[폴더/베타.md#소제목]] [[2026-11-30 1400 회의#^a-1]]')).toBe(
      '(첨부: 그림.png) (첨부: 설명) 알파 프로젝트 베타 2026-11-30 1400 회의',
    );
  });
  it('removes block ids at line end', () => {
    expect(stripObsidian('- [ ] 작업 ^a-20261130-1400-1')).toBe('- [ ] 작업');
  });
  it('rewrites every Tasks emoji', () => {
    expect(stripObsidian('- [ ] t 📅 2026-12-05 ⏳ 2026-12-01 🛫 2026-11-30 ➕ 2026-11-29 ✅ 2026-12-06 ^id')).toBe(
      '- [ ] t (기한 2026-12-05) (예정 2026-12-01) (시작 2026-11-30) (생성 2026-11-29) (완료 2026-12-06)',
    );
    expect(stripObsidian('- [ ] t 🔁 every week 📅 2026-12-05')).toBe('- [ ] t (반복: every week) (기한 2026-12-05)');
    expect(stripObsidian('- [ ] t 🔺 ⏫ 🔼 🔽 ⏬')).toBe('- [ ] t');
  });
  it('turns callout headers into bold titles', () => {
    expect(stripObsidian('> [!note]+ 추가 분석 · ChatGPT\n> 본문 줄')).toBe('> **추가 분석 · ChatGPT**\n> 본문 줄');
    expect(stripObsidian('> [!quote]- 이전 정리본')).toBe('> **이전 정리본**');
    expect(stripObsidian('> [!warning]')).toBe('> **warning**');
  });
  it('leaves fenced code untouched', () => {
    const md = '앞 [[링크]]\n```\n[[링크]] ^id\n%% 주석 %%\n- [ ] x 📅 2026-12-05\n```\n뒤 [[링크]]\n~~~\n[[틸드]]\n~~~';
    expect(stripObsidian(md)).toBe('앞 링크\n```\n[[링크]] ^id\n%% 주석 %%\n- [ ] x 📅 2026-12-05\n```\n뒤 링크\n~~~\n[[틸드]]\n~~~');
  });
  it('collapses blank lines and trims', () => {
    expect(stripObsidian('\n\n앞\n\n\n\n뒤\n\n')).toBe('앞\n\n뒤');
  });
  it('handles CRLF input', () => {
    expect(stripObsidian('---\r\na: 1\r\n---\r\n[[x]]\r\n')).toBe('x');
  });
});
