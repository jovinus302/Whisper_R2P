import { describe, expect, it } from 'vitest';
import { InvalidInputError } from '../../src/vault/model';
import {
  contextPackPath,
  insightNotePath,
  intelligencePaths,
  preReviewNoteName,
  preReviewNotePath,
  reviewerNotePath,
  signalNotePath,
  joinPath,
  meetingBaseName,
  meetingNotePath,
  noteNameFromPath,
  normalizeRoot,
  personNotePath,
  projectNotePath,
  sanitizeFileName,
  transcriptNoteName,
  transcriptNotePath,
  unwikilink,
  vaultPaths,
  withCollisionSuffix,
  wikilink,
} from '../../src/vault/paths';

describe('normalizeRoot / joinPath / vaultPaths', () => {
  it('normalises roots', () => {
    expect(normalizeRoot('  /R2P/ ')).toBe('R2P');
    expect(normalizeRoot('a//b/')).toBe('a/b');
    expect(normalizeRoot('')).toBe('');
    expect(normalizeRoot('/')).toBe('');
  });
  it('joins skipping empty parts', () => {
    expect(joinPath('', 'a', '', 'b.md')).toBe('a/b.md');
    expect(joinPath('R2P', 'People')).toBe('R2P/People');
  });
  it('builds vault paths, with and without root', () => {
    const p = vaultPaths('R2P');
    expect(p.index).toBe('R2P/00 Context/Index.md');
    expect(p.gitignore).toBe('.gitignore');
    expect(vaultPaths('').claudeMd).toBe('CLAUDE.md');
    expect(vaultPaths('').peopleDir).toBe('People');
  });
});

describe('sanitizeFileName', () => {
  it('replaces forbidden characters and collapses whitespace', () => {
    expect(sanitizeFileName('주간/회의: 알파 | 베타?')).toBe('주간 회의 알파 베타');
    expect(sanitizeFileName('a#b^c[d]e')).toBe('a b c d e');
    expect(sanitizeFileName('a\u0001b\tc')).toBe('a b c');
    expect(sanitizeFileName('  ..제목..  ')).toBe('제목');
  });
  it('truncates by code point, not UTF-16 unit', () => {
    const long = '가'.repeat(80);
    expect(Array.from(sanitizeFileName(long))).toHaveLength(60);
    const emoji = '😀'.repeat(70);
    expect(Array.from(sanitizeFileName(emoji))).toHaveLength(60);
    expect(sanitizeFileName('가나다라마', 3)).toBe('가나다');
  });
  it('falls back when empty', () => {
    expect(sanitizeFileName('///')).toBe('회의');
    expect(sanitizeFileName('', 60, '이름없음')).toBe('이름없음');
  });
});

describe('meeting names', () => {
  it('uses start time when valid', () => {
    expect(meetingBaseName({ date: '2026-11-30', startTime: '14:00', title: '주간회의' })).toBe('2026-11-30 1400 주간회의');
    expect(meetingBaseName({ date: '2026-11-30', startTime: '9:05', title: '주간회의' })).toBe('2026-11-30 0905 주간회의');
  });
  it('omits the time when absent or invalid', () => {
    expect(meetingBaseName({ date: '2026-11-30', title: '주간회의' })).toBe('2026-11-30 주간회의');
    expect(meetingBaseName({ date: '2026-11-30', startTime: 'soon', title: '주간회의' })).toBe('2026-11-30 주간회의');
  });
  it('rejects non-ISO dates', () => {
    expect(() => meetingBaseName({ date: '2026/11/30', title: 'x' })).toThrow(InvalidInputError);
    expect(() => meetingBaseName({ date: '2026-02-30', title: 'x' })).toThrow(InvalidInputError);
  });
  it('sanitises Korean titles with forbidden characters', () => {
    expect(meetingBaseName({ date: '2026-11-30', startTime: '14:00', title: '알파: 킥오프/1차?' })).toBe('2026-11-30 1400 알파 킥오프 1차');
  });
  it('adds collision suffixes', () => {
    expect(withCollisionSuffix('a', 1)).toBe('a');
    expect(withCollisionSuffix('a', 0)).toBe('a');
    expect(withCollisionSuffix('a', 2)).toBe('a (2)');
  });
});

describe('note paths', () => {
  it('derives year/month folders from the name', () => {
    expect(meetingNotePath('R2P', '2026-11-30 1400 주간회의')).toBe('R2P/Meetings/2026/11/2026-11-30 1400 주간회의.md');
    expect(transcriptNotePath('R2P', '2026-11-30 1400 주간회의')).toBe(
      'R2P/Transcripts/2026/11/2026-11-30 1400 주간회의 (transcript).md',
    );
    expect(transcriptNoteName('x')).toBe('x (transcript)');
    expect(() => meetingNotePath('R2P', '주간회의')).toThrow(InvalidInputError);
  });
  it('builds project, pack and person paths with sanitising', () => {
    expect(projectNotePath('R2P', '알파')).toBe('R2P/Projects/알파/알파.md');
    expect(projectNotePath('R2P', '알파/베타')).toBe('R2P/Projects/알파 베타/알파 베타.md');
    expect(contextPackPath('R2P', '알파')).toBe('R2P/Projects/알파/알파 - context pack.md');
    expect(personNotePath('R2P', '김하늘')).toBe('R2P/People/김하늘.md');
    expect(personNotePath('', '김하늘')).toBe('People/김하늘.md');
  });
  it('extracts note names', () => {
    expect(noteNameFromPath('R2P/Meetings/2026/11/a b.md')).toBe('a b');
    expect(noteNameFromPath('x.md')).toBe('x');
  });
});

describe('wikilinks', () => {
  it('builds and strips', () => {
    expect(wikilink('알파')).toBe('[[알파]]');
    expect(unwikilink('[[알파]]')).toBe('알파');
    expect(unwikilink('[[알파|프로젝트 알파]]')).toBe('알파');
    expect(unwikilink('[[알파#결정]]')).toBe('알파');
    expect(unwikilink('"[[알파]]"')).toBe('알파');
    expect(unwikilink('  평문  ')).toBe('평문');
    expect(unwikilink('Unsorted')).toBe('Unsorted');
  });
});

describe('vaultPaths glossary', () => {
  it('puts the glossary under 00 Context', () => {
    expect(vaultPaths('R2P').glossary).toBe('R2P/00 Context/Glossary.md');
  });
});

describe('review intelligence paths', () => {
  it('suffixes keep the basenames apart from meeting, People and project notes', () => {
    const p = intelligencePaths('R2P');
    expect(p.criteria).toBe('R2P/Intelligence/Criteria/리뷰 평가 기준.md');
    expect(signalNotePath('R2P', '2026-11-30 1400 주간회의')).toBe('R2P/Intelligence/Review Signals/2026-11-30 1400 주간회의 (리뷰 신호).md');
    expect(reviewerNotePath('R2P', '박리뷰')).toBe('R2P/Intelligence/Reviewers/박리뷰 (리뷰어).md');
    expect(insightNotePath('R2P', '알파')).toBe('R2P/Intelligence/Project Insights/알파 - 리뷰 레이더.md');
    expect(preReviewNotePath('', preReviewNoteName('알파/베타', '2026-12-01', 2))).toBe('Intelligence/Pre-Reviews/알파 베타 2026-12-01 사전 리뷰 (2).md');
    expect(vaultPaths('R2P').intelligenceDir).toBe('R2P/Intelligence');
  });
});
