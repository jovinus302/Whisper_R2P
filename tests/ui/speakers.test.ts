import { describe, expect, it } from 'vitest';
import { isUnnamedLabel, renameConfirmBody, sharePercent, speakerCandidates } from '../../src/ui/logic/speakers';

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
