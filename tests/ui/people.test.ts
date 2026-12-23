import { describe, expect, it } from 'vitest';
import type { PersonUsage } from '../../src/app/people';
import {
  deleteBlockedBody,
  deleteConfirmBody,
  filterPeople,
  peopleNoteLine,
  renameDoneText,
  renamePreviewLine,
  usageText,
} from '../../src/ui/logic/people';
import { peopleTrashedText } from '../../src/ui/logic/speakers';

const m = (over: object) => ({
  path: 'p.md',
  title: '첫회의',
  date: '2026-11-30',
  reviewed: false,
  speaker: 0,
  attendee: false,
  roleMap: 0,
  mention: 0,
  spellings: [],
  moving: false,
  ...over,
});
const usage = (meetings: object[]): PersonUsage => ({ name: '이바다', meetings: meetings.map(m), unreadable: [] });

describe('people copy', () => {
  it('words the usage', () => {
    expect(usageText(null)).toBe('확인 중…');
    expect(usageText(usage([]))).toBe('쓰는 회의 없음');
    expect(usageText(usage([{ speaker: 3, attendee: true }, { speaker: 2 }]))).toBe('회의 2개 · 화자 2 · 참석자 1');
  });
  it('words delete confirm and block', () => {
    expect(deleteConfirmBody('이바다', true, null)).toBe('‘이바다’ 인물 노트(빈 노트)를 휴지통으로 옮깁니다. 회의 노트와 전사는 바뀌지 않습니다.');
    expect(deleteConfirmBody('이바다', false, usage([{ mention: 2 }]))).toContain('직접 쓴 내용');
    expect(deleteConfirmBody('이바다', false, usage([{ mention: 2 }]))).toContain('요약 2곳');
    expect(deleteBlockedBody('이바다', usage([{ speaker: 1 }, { attendee: true, title: '둘째' }, { speaker: 1, title: '셋째' }]))).toBe(
      '‘이바다’은(는) 회의 3개에서 화자 또는 참석자로 쓰이고 있습니다: 첫회의, 둘째 외 1개. 이름이 틀렸다면 이름을 바꿔 주세요.',
    );
  });
  it('words rename preview and result', () => {
    expect(renamePreviewLine({ ...m({ speaker: 12, attendee: true, roleMap: 0, mention: 3 }), skip: null })).toBe('화자 발언 12 · 참석자 · 요약 3');
    expect(renamePreviewLine({ ...m({}), skip: '지금 처리 중인 회의입니다' })).toBe('지금 처리 중인 회의입니다');
    expect(peopleNoteLine({ from: '이바다', to: '김하늘', people: 'merge' })).toContain('빈 노트 ‘이바다’는 지우고');
    expect(peopleNoteLine({ from: '이바다', to: '김하늘', people: 'none' })).toBeNull();
    expect(renameDoneText('이바다', '김하늘', { done: ['a', 'b'], skipped: [{ path: 'c', reason: 'x' }] })).toBe(
      '‘이바다’ → ‘김하늘’: 회의 2개를 바꿨습니다. 1개는 건너뛰었습니다.',
    );
  });
  it('filters and words the trash notice', () => {
    expect(filterPeople([{ name: '이바다' }, { name: '김하늘' }], '하').map((x) => x.name)).toEqual(['김하늘']);
    expect(peopleTrashedText([])).toBe('');
    expect(peopleTrashedText(['이바다'])).toBe(' 쓰지 않는 인물 노트 ‘이바다’를 휴지통으로 옮겼습니다.');
    expect(peopleTrashedText(['이바다', '최노을'])).toBe(' 쓰지 않는 인물 노트 ‘이바다’ 외 1개를 휴지통으로 옮겼습니다.');
  });
});
