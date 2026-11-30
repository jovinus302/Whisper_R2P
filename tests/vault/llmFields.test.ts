import { describe, expect, it } from 'vitest';
import { cleanPersonName, firstTextLine, guardDueAgainstTask, stripLineMarkers } from '../../src/vault';

describe('cleanPersonName', () => {
  it('maps placeholder strings to null and trims real names', () => {
    for (const bad of ['null', 'NULL', ' none ', 'N/A', 'tbd', '없음', '미정', '미지정', '-', '', '   ']) {
      expect(cleanPersonName(bad)).toBeNull();
    }
    expect(cleanPersonName(null)).toBeNull();
    expect(cleanPersonName('  김하늘 ')).toBe('김하늘');
    expect(cleanPersonName('Nullah')).toBe('Nullah');
  });
});

describe('guardDueAgainstTask', () => {
  const due = '2026-12-22';
  const dropped = (task: string, d: string | null = due): boolean => guardDueAgainstTask(task, d).due === null;

  it('drops a date that is only the object of the task', () => {
    expect(dropped('보고 일정을 22일로 옮겨 달라고 요청')).toBe(true);
    expect(dropped('회의를 12월 22일로 변경 요청')).toBe(true);
    expect(dropped('회의를 12/22로 변경 요청')).toBe(true);
    expect(dropped('회의를 12-22로 변경 요청')).toBe(true);
    expect(dropped('move the review to 2026-12-22')).toBe(true);
    const r = guardDueAgainstTask('보고 일정을 22일로 옮겨 달라고 요청', due);
    expect(r.warning).toContain('기한으로 보기 어려운 날짜를 제외함: 2026-12-22');
  });

  it('keeps the date when it is marked as a deadline or not mentioned', () => {
    expect(dropped('22일까지 시안 제출')).toBe(false);
    expect(dropped('12월 22일 이전에 제출')).toBe(false);
    expect(dropped('12/22 마감으로 제출')).toBe(false);
    expect(dropped('submit by 12/22')).toBe(false);
    expect(dropped('submit until 22일')).toBe(false);
    expect(dropped('기한 22일, 시안 제출')).toBe(false);
    expect(dropped('시안 제출')).toBe(false);
    expect(dropped('회의를 23일로 변경 요청')).toBe(false);
    expect(dropped('회의를 11월 22일로 변경 요청')).toBe(false);
    expect(guardDueAgainstTask('시안 제출', null)).toEqual({ due: null, warning: null });
  });

  it('keeps a due date if any mention of it is a deadline', () => {
    expect(dropped('22일 회의를 앞당기고 22일까지 자료 제출')).toBe(false);
  });
});

describe('stripLineMarkers / firstTextLine', () => {
  it('removes list, quote, heading and checkbox markers', () => {
    expect(stripLineMarkers('- 항목')).toBe('항목');
    expect(stripLineMarkers('+ 항목')).toBe('항목');
    expect(stripLineMarkers('• 항목')).toBe('항목');
    expect(stripLineMarkers('​- – 항목')).toBe('항목');
    expect(stripLineMarkers('2) 항목')).toBe('항목');
    expect(stripLineMarkers('> - [x] 항목')).toBe('항목');
    expect(stripLineMarkers('### 항목')).toBe('항목');
    expect(stripLineMarkers('-5도 이하')).toBe('-5도 이하');
    expect(firstTextLine('\n-\n  * 첫 줄\n둘째')).toBe('첫 줄');
    expect(firstTextLine('')).toBe('');
  });
});
