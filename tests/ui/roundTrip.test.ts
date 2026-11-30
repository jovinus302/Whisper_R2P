import { describe, expect, it } from 'vitest';
import { clearPending, composePrompt, hashText, isOwnPrompt, makePending, pendingFor, sendKinds, upsertPending } from '../../src/ui/logic/roundTrip';

const TEXT = '# 회의 정리본\n\n' + '프로젝트 알파의 일정과 담당자를 논의했습니다. '.repeat(10);

describe('roundTrip', () => {
  it('composePrompt keeps the text when the request is empty', () => {
    expect(composePrompt('본문', '  ')).toBe('본문');
    expect(composePrompt('본문', '요청')).toBe('요청\n\n---\n\n본문');
  });
  it('hashText ignores CRLF and surrounding whitespace', () => {
    expect(hashText('a\r\nb\r\n')).toBe(hashText(' a\nb'));
    expect(hashText('a')).not.toBe(hashText('b'));
  });
  it('isOwnPrompt detects our own text and a prefix, not a real answer', () => {
    const p = makePending('m.md', 'summary', '', TEXT, 1000);
    expect(isOwnPrompt(TEXT, p)).toBe(true);
    expect(isOwnPrompt(`${TEXT}\n\n(추가 요청)`, p)).toBe(true);
    expect(isOwnPrompt('결정: 베타 출시는 1월로 확정하기로 했습니다. 담당은 김하늘입니다.', p)).toBe(false);
    expect(isOwnPrompt(TEXT, null)).toBe(false);
  });
  it('pendingFor respects meeting and age; upsert keeps one per meeting and 20 at most', () => {
    const a = makePending('a.md', 'summary', 'q', 'x', 1000);
    const b = makePending('b.md', 'summary', 'q', 'y', 2000);
    let list = upsertPending(upsertPending([], a), b);
    expect(pendingFor(list, 'a.md', 1500)).toEqual(a);
    expect(pendingFor(list, 'a.md', 1000 + 25 * 3600_000)).toBeNull();
    expect(pendingFor(list, 'c.md', 1500)).toBeNull();
    list = upsertPending(list, makePending('a.md', 'transcript', 'q2', 'z', 3000));
    expect(list.filter((p) => p.meetingPath === 'a.md')).toHaveLength(1);
    expect(list[0].meetingPath).toBe('a.md');
    for (let i = 0; i < 30; i++) list = upsertPending(list, makePending(`m${i}.md`, 'summary', '', 'x', 4000 + i));
    expect(list).toHaveLength(20);
    expect(clearPending(list, 'm29.md').some((p) => p.meetingPath === 'm29.md')).toBe(false);
  });
  it('sendKinds hides what is unavailable', () => {
    expect(sendKinds({ hasProject: false, hasTranscript: false, selectionCount: 0 }).map((k) => k.id)).toEqual(['summary']);
    expect(sendKinds({ hasProject: true, hasTranscript: true, selectionCount: 3 }).map((k) => k.id)).toEqual([
      'summary',
      'summary+context',
      'transcript',
      'selection',
    ]);
  });
});
