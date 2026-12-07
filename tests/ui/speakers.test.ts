import { describe, expect, it } from 'vitest';
import { isUnnamedLabel, reassignNoticeText, renameConfirmBody, scopeChoiceBody, scopeOptions, sharePercent, speakerCandidates } from '../../src/ui/logic/speakers';

describe('speakerCandidates', () => {
  it('attendees first, then people; dedupes case-insensitively; drops labels and excluded', () => {
    expect(speakerCandidates(['김하늘', '화자 1', '이바다'], ['이바다', 'alice', 'Alice', '홍길동', '참석자2'], { exclude: ['홍길동'] })).toEqual([
      '김하늘',
      '이바다',
      'alice',
    ]);
  });

  it('caps the list', () => {
    const people = Array.from({ length: 40 }, (_, i) => `사람${i}`);
    expect(speakerCandidates([], people)).toHaveLength(24);
    expect(speakerCandidates([], people, { max: 5 })).toHaveLength(5);
  });
});

describe('labels and shares', () => {
  it('detects unnamed labels', () => {
    expect(isUnnamedLabel('화자 1')).toBe(true);
    expect(isUnnamedLabel(' Speaker3 ')).toBe(true);
    expect(isUnnamedLabel('김하늘')).toBe(false);
  });

  it('computes percentages safely', () => {
    expect(sharePercent(1, 4)).toBe(25);
    expect(sharePercent(1, 0)).toBe(0);
  });
});

describe('renameConfirmBody', () => {
  it('says what changes and adds the merge sentence for an existing speaker', () => {
    expect(renameConfirmBody('화자 1', '김하늘', ['화자 1'])).toBe(
      '‘화자 1’을(를) ‘김하늘’(으)로 바꿉니다. 전사 노트와 회의·프로젝트 노트의 표기가 함께 바뀝니다.',
    );
    expect(renameConfirmBody('화자 1', '김하늘', ['화자 1', '김하늘'])).toContain('한 사람으로 합쳐집니다');
  });
});

describe('scope choice texts', () => {
  const base = { label: '화자1', name: '김하늘', timeLabel: '01:10', fromHere: 2, all: 3 };
  it('lists the three options in order with only 전체 구간 highlighted', () => {
    const o = scopeOptions(base);
    expect(o.map((x) => x.scope)).toEqual(['one', 'fromHere', 'all']);
    expect(o.map((x) => x.title)).toEqual(['이 구간만', '이 구간부터', '전체 구간']);
    expect(o.map((x) => x.cta)).toEqual([false, false, true]);
    expect(o[0].detail).toBe('01:10 발언 1개');
    expect(o[1].detail).toBe('01:10부터 ‘화자1’의 발언 2개');
    expect(o[2].detail).toContain('발언 3개 모두');
  });
  it('flags fromHere equal to all', () => {
    expect(scopeOptions({ ...base, fromHere: 3 })[1].detail).toContain('전체 구간과 같음');
  });
  it('mentions the merge only for an existing speaker', () => {
    expect(scopeChoiceBody('김하늘', ['화자1'])).toBe('어느 발언을 바꿀까요?');
    expect(scopeChoiceBody('김하늘', ['화자1', '김하늘'])).toContain('이미 이 회의의 화자');
  });
  it('words the notice per case', () => {
    const r = { scope: 'one' as const, changed: [1], notesUntouched: true, warnings: [] as string[] };
    expect(reassignNoticeText('화자1', '김하늘', { ...r, changed: [] })).toBe('바꿀 내용이 없습니다.');
    expect(reassignNoticeText('화자1', '김하늘', r)).toContain('발언 1개를 바꿨습니다');
    expect(reassignNoticeText('화자1', '김하늘', { ...r, scope: 'range', changed: [1, 3] })).toContain('2개 구간을 ‘김하늘’(으)로 바꿨습니다');
    expect(reassignNoticeText('화자1', '김하늘', { ...r, scope: 'all', notesUntouched: false, warnings: ['경고'] })).toBe(
      '화자 이름을 바꿨습니다. ‘화자1’ → ‘김하늘’ 경고',
    );
  });
});
