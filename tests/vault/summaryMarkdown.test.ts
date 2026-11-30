import { describe, expect, it } from 'vitest';
import { newAction } from '../../src/vault/actions';
import type { MeetingSummary } from '../../src/vault/model';
import { emptySummary, formatTimestamps, normalizeSummary, parseCanonicalBody, renderCanonicalBody } from '../../src/vault/summaryMarkdown';

function expectedAfterParse(n: MeetingSummary): MeetingSummary {
  return { ...n, attendeesDetected: [], newPeople: [], newProject: null };
}

function roundTrip(s: MeetingSummary): { normalized: MeetingSummary; parsed: MeetingSummary | null; body: string } {
  const normalized = normalizeSummary(s);
  const body = renderCanonicalBody(normalized);
  return { normalized, parsed: parseCanonicalBody(body), body };
}

describe('canonical summary round trip (4.4 property)', () => {
  it('all sections empty', () => {
    const { normalized, parsed, body } = roundTrip(emptySummary());
    expect(body).toBe(
      [
        '## 요약',
        '- 없음',
        '',
        '## 결정사항',
        '- 없음',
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
      ].join('\n'),
    );
    expect(parsed).toEqual(expectedAfterParse(normalized));
  });

  it('with clarifications, corrections, owners and timestamps', () => {
    const s: MeetingSummary = {
      ...emptySummary(),
      summary: ['알파 출시 일정을 논의했다.', '예산은 유지하기로 했다.'],
      clarifications: [
        { speaker: '김하늘', notThis: '출시 연기', butThis: '출시 일정 재확인', timestamps: [4000, 730] },
        { speaker: null, notThis: '예산 삭감', butThis: '예산 유지', timestamps: [2400] },
      ],
      decisions: [
        { text: '베타 출시는 1월로 확정', decidedBy: '이바다', timestamps: [2530] },
        { text: '주간회의는 월요일 유지', decidedBy: null, timestamps: [] },
      ],
      actionItems: [
        newAction({ id: 'a-20261130-1400-1', task: '견적서 발송', owner: '김하늘', ownerInferred: true, due: '2026-12-05', timestamps: [720] }),
        newAction({ id: 'a-20261130-1400-2', task: '일정표 갱신', owner: '화자2', timestamps: [] }),
        newAction({ id: 'a-20261130-1400-3', task: '자료 정리', owner: null, done: true, doneDate: '2026-12-06' }),
      ],
      topics: [
        {
          title: '출시 일정',
          timestamps: [600, 900],
          points: [
            { speaker: '김하늘', text: '1월 둘째 주가 가능하다', timestamps: [620] },
            { speaker: null, text: '테스트 기간이 필요하다', timestamps: [] },
          ],
        },
        { title: '예산', timestamps: [], points: [] },
      ],
      openQuestions: ['베타 사용자 수는?'],
      followUps: ['다음 주 월요일 점검'],
      corrections: [
        { heard: '알파카', corrected: '알파', basis: '앞뒤 문맥상 프로젝트 이름' },
        { heard: '배타', corrected: '베타', basis: '' },
      ],
      attendeesDetected: ['김하늘', '이바다'],
      newPeople: ['이바다'],
      newProject: '감마',
    };
    const { normalized, parsed, body } = roundTrip(s);
    expect(body).toContain('## 해석 주의');
    expect(body).toContain('- **김하늘**: "출시 연기"가 아니라 "출시 일정 재확인" (00:12:10, 01:06:40)');
    expect(body).toContain('- "예산 삭감"가 아니라 "예산 유지" (00:40:00)');
    expect(body).toContain('- **이바다**: 베타 출시는 1월로 확정 (00:42:10)');
    expect(body).toContain('- [ ] 견적서 발송 (00:12:00) — [[김하늘]] (추정) 📅 2026-12-05 ^a-20261130-1400-1');
    expect(body).toContain('- [ ] 일정표 갱신 — 화자2 ^a-20261130-1400-2');
    expect(body).toContain('- [x] 자료 정리 ✅ 2026-12-06 ^a-20261130-1400-3');
    expect(body).toContain('### 출시 일정 (00:10:00, 00:15:00)');
    expect(body).toContain('## 전사 보정');
    expect(body).toContain('- "알파카" → "알파" — 앞뒤 문맥상 프로젝트 이름');
    expect(parsed).toEqual(expectedAfterParse(normalized));
    expect(parsed?.attendeesDetected).toEqual([]);
    expect(parsed?.newProject).toBeNull();
  });

  it('nasty text: quotes, trailing timestamps, leading bold, newlines, dashes', () => {
    const s: MeetingSummary = {
      ...emptySummary(),
      summary: ['**김하늘**: 요약 한 줄 (00:01:02)', '  * 별표로 시작\n두 번째 줄  ', '없음', '', '"따옴표" 포함 — 대시'],
      clarifications: [{ speaker: '**박구름**', notThis: '"큰" 따옴표', butThis: '작은 "따옴표"', timestamps: [1.7, 1.2, -4] }],
      decisions: [
        { text: '**이바다**: 결정 내용 (00:05:00) (00:06:00)', decidedBy: '김철수', timestamps: [300] },
        { text: '없음', decidedBy: null, timestamps: [] },
      ],
      actionItems: [
        newAction({ id: 'a-1', task: '검토 — 승인 (00:01:02)', owner: '박구름 (추정)', due: '2026-02-30' }),
        newAction({ id: 'a-2', task: '*** 별표', owner: '  ' }),
        newAction({ id: 'a-3', task: '담당자 괄호', owner: '김철수(PM)', ownerInferred: false }),
      ],
      topics: [
        { title: '*제목 (00:10:00)', timestamps: [], points: [{ speaker: '*', text: '없음', timestamps: [] }, { speaker: ' 화자1 ', text: '발언 (00:10:30)', timestamps: [] }] },
        { title: '', timestamps: [], points: [] },
      ],
      openQuestions: ['질문? (00:20:00)'],
      followUps: [],
      corrections: [{ heard: '"가"', corrected: '"나"', basis: '"근거" — 설명' }],
    };
    const { normalized, parsed } = roundTrip(s);
    // sanity of normalisation
    expect(normalized.summary).toEqual(['요약 한 줄', '별표로 시작 두 번째 줄', '"따옴표" 포함 — 대시']);
    expect(normalized.clarifications[0]).toEqual({ speaker: '박구름', notThis: "'큰' 따옴표", butThis: "작은 '따옴표'", timestamps: [1, 2] });
    expect(normalized.decisions).toHaveLength(1);
    expect(normalized.decisions[0].timestamps).toEqual([300, 360]);
    expect(normalized.actionItems[0]).toMatchObject({ task: '검토 - 승인', owner: '박구름', ownerInferred: true, due: null, timestamps: [62] });
    expect(normalized.actionItems[1]).toMatchObject({ task: '별표', owner: null, ownerInferred: false });
    expect(normalized.actionItems[2].owner).toBe('김철수 PM');
    expect(normalized.topics).toHaveLength(1);
    expect(normalized.topics[0].title).toBe('제목');
    expect(normalized.topics[0].points).toEqual([{ speaker: '화자1', text: '발언', timestamps: [630] }]);
    expect(parsed).toEqual(expectedAfterParse(normalized));
  });

  it('is idempotent', () => {
    const s: MeetingSummary = { ...emptySummary(), summary: ['**김하늘**: a (00:00:05)'], decisions: [{ text: 'b "c"', decidedBy: '*x*', timestamps: [3.2] }] };
    const once = normalizeSummary(s);
    expect(normalizeSummary(once)).toEqual(once);
  });
});

describe('parseCanonicalBody mismatch handling', () => {
  it('returns null when a required heading is missing', () => {
    expect(parseCanonicalBody('## 요약\n- a')).toBeNull();
    expect(parseCanonicalBody('그냥 문서')).toBeNull();
  });
  it('returns null for unparseable action or clarification lines', () => {
    const body = renderCanonicalBody(normalizeSummary(emptySummary()));
    expect(parseCanonicalBody(body.replace('## 액션 아이템\n- 없음', '## 액션 아이템\n- [ ] 아이디 없음'))).toBeNull();
    expect(parseCanonicalBody(body.replace('## 결정사항', '## 해석 주의\n- 형식이 다름\n\n## 결정사항'))).toBeNull();
  });
  it('ignores lines that do not start with "- " and tolerates CRLF', () => {
    const body = renderCanonicalBody(normalizeSummary({ ...emptySummary(), summary: ['한 줄'] }));
    const messy = body.replace('## 요약\n', '## 요약\n설명 문장\n').split('\n').join('\r\n');
    expect(parseCanonicalBody(messy)?.summary).toEqual(['한 줄']);
  });
  it('rejects duplicate section headings', () => {
    const body = renderCanonicalBody(normalizeSummary(emptySummary()));
    expect(parseCanonicalBody(body + '\n\n## 요약\n- 중복')).toBeNull();
  });
});

describe('formatTimestamps', () => {
  it('formats with a leading space', () => {
    expect(formatTimestamps([])).toBe('');
    expect(formatTimestamps([62, 184])).toBe(' (00:01:02, 00:03:04)');
  });
});
