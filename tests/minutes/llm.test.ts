import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/types';
import type { LlmClient } from '../../src/types';
import { buildMinutesSystem, buildMinutesUser, attendeeLines, isRoleOnly, mapMinutesJson, restructureMinutes } from '../../src/llm';
import { LlmCallError, minutesTranscript, notesConfigFromSettings } from '../../src/vault';
import { jsonResult } from '../llm/fakeLlm';
import { MINUTES_FIXTURE, makeMeta, rawMinutesJson } from '../llm/fixtures';

const emptyCtx = { people: [], projects: [], glossary: [], projectContext: null, recent: [] } as never;
const input = (text: string, over: Record<string, unknown> = {}) => ({
  transcript: minutesTranscript(text),
  meta: makeMeta({ sourceKind: 'minutes', minutesMode: 'restructure', title: '도서관 과제 리뷰', date: '2026-03-05', startTime: undefined, attendees: [] }),
  context: { people: [], projects: [], ...(emptyCtx as object) } as never,
  model: 'm',
  outputLanguage: 'ko',
  ...over,
});

describe('isRoleOnly', () => {
  it('detects roles and abbreviations, not names', () => {
    for (const v of ['TL', 'VP', '소장', '팀장님', 'PM', ' CTO ']) expect(isRoleOnly(v)).toBe(true);
    for (const v of ['가나다', '라마바', '김하늘']) expect(isRoleOnly(v)).toBe(false);
  });
});

describe('attendeeLines', () => {
  it('is empty for the fixture and reads label lines and bullet lists', () => {
    expect(attendeeLines(MINUTES_FIXTURE)).toBe('');
    expect(attendeeLines('참석자: 가나다, 라마바 (기획팀)\n내용')).toBe('가나다, 라마바 (기획팀)');
    expect(attendeeLines('**참석자**:\n- 가나다\n- 라마바\n\n## 안건\n- 사마아')).toBe('가나다\n라마바');
  });
});

describe('mapMinutesJson', () => {
  it('turns role words into nothing and keeps all points in order', () => {
    const bad = rawMinutesJson({
      action_items: [{ task: '범위 문서를 다시 정리할 것', owner: 'PM', owner_inferred: true, due: null, timestamps: ['00:00:10'] }],
      decisions: [{ text: '출시 범위를 줄인다', decided_by: 'CTO', timestamps: [] }],
      attendees_detected: ['PM', 'CTO'],
      new_people: ['PM', 'CTO'],
    });
    (bad.topics as { points: { speaker: string | null }[] }[])[1].points[0].speaker = 'CTO';
    const r = mapMinutesJson(bad, input(MINUTES_FIXTURE));
    expect(r.summary.actionItems[0].owner).toBeNull();
    expect(r.summary.actionItems[0].ownerInferred).toBe(false);
    expect(r.summary.decisions[0].decidedBy).toBeNull();
    expect(r.summary.topics[1].points[0].speaker).toBeNull();
    expect(r.summary.attendeesDetected).toEqual([]);
    expect(r.summary.newPeople).toEqual([]);
    expect(r.warnings.filter((w) => w.includes('PM') || w.includes('CTO'))).toEqual([]);
    expect(r.summary.topics.flatMap((t) => t.points.map((p) => p.text.slice(0, 6)))).toHaveLength(9);
    expect(r.summary.topics[0].points[2].text).toContain('노쇼 패널티');
    expect(r.summary.topics.every((t) => t.timestamps.length === 0 && t.points.every((p) => p.timestamps.length === 0))).toBe(true);
    expect(r.summary.corrections).toEqual([]);
  });

  it('keeps an owner only when the name is in the text', () => {
    const mk = (owner: string) => rawMinutesJson({ action_items: [{ task: '정리할 것', owner, owner_inferred: false, due: null, timestamps: [] }] });
    const without = mapMinutesJson(mk('가나다'), input(MINUTES_FIXTURE));
    expect(without.summary.actionItems[0].owner).toBeNull();
    expect(without.warnings.some((w) => w.includes('가나다'))).toBe(true);
    const text = `${MINUTES_FIXTURE}\n- [가나다] 정리할 것\n`;
    expect(mapMinutesJson(mk('가나다'), input(text)).summary.actionItems[0].owner).toBe('가나다');
  });

  it('attendees only from an explicit attendee line', () => {
    const text = `참석자: 가나다, 라마바 (기획팀)\n\n${MINUTES_FIXTURE}`;
    const raw = rawMinutesJson({ attendees_detected: ['가나다', '라마바', '사마아', 'PM'], new_people: ['가나다', '라마바', '사마아'] });
    const r = mapMinutesJson(raw, input(text));
    expect(r.summary.attendeesDetected).toEqual(['가나다', '라마바']);
    expect(r.summary.newPeople).toEqual(['가나다', '라마바']);
    const none = mapMinutesJson(raw, input(MINUTES_FIXTURE));
    expect(none.summary.attendeesDetected).toEqual([]);
  });
});

describe('prompts and call', () => {
  it('system prompt holds the key rules; user prompt has minutes only', () => {
    const sys = buildMinutesSystem('ko');
    expect(sys).toContain('A role, title or abbreviation used instead of a name');
    expect(sys).toContain('Feedback, evaluations');
    expect(sys).toContain('requirements ("~필요"');
    expect(sys).toContain('One topic per lowest heading');
    expect(sys).not.toContain('{LANGUAGE}');
    const user = buildMinutesUser(input(MINUTES_FIXTURE));
    expect(user).toContain('<minutes>');
    expect(user).toContain('### ① 일정의 현실성');
    expect(user).not.toContain('<context>');
    expect(user).not.toContain('<glossary_terms>');
    expect(user).toContain('title: 도서관 과제 리뷰 (사용자가 정한 제목)');
    expect(user).toContain('start: 미상');
  });

  it('calls with schema meeting_minutes; too short text throws without a call', async () => {
    const seen: string[] = [];
    const llm: LlmClient = {
      async chat(req) {
        seen.push(req.jsonSchema?.name ?? '');
        return jsonResult(rawMinutesJson());
      },
    };
    const res = await restructureMinutes(llm, input(MINUTES_FIXTURE) as never);
    expect(seen).toEqual(['meeting_minutes']);
    expect(res.summary.topics).toHaveLength(4);
    expect(res.meetingTitle).toBe('도서관 좌석 예약 앱 과제 PM·CTO 리뷰');
    await expect(restructureMinutes(llm, input('짧음') as never)).rejects.toBeInstanceOf(LlmCallError);
    expect(seen).toHaveLength(1);
  });
});


describe('role map', () => {
  const withMap = (over: Record<string, unknown> = {}) =>
    input(MINUTES_FIXTURE, {
      meta: makeMeta({
        sourceKind: 'minutes',
        minutesMode: 'restructure',
        title: '도서관 과제 리뷰',
        date: '2026-03-05',
        startTime: undefined,
        attendees: ['한새봄 파트장', '서지호 상무'],
        roleMap: { PM: '한새봄 파트장', CTO: '서지호 상무' },
        ...over,
      }),
    });

  it('a full name with a title is a person, a bare title is a role', () => {
    expect(isRoleOnly('서지호 상무')).toBe(false);
    expect(isRoleOnly('한새봄 파트장')).toBe(false);
    expect(isRoleOnly('상무')).toBe(true);
  });

  it('attributes a mapped role section to the person; unmapped roles stay dropped', () => {
    const raw = rawMinutesJson({
      action_items: [
        { task: '범위 문서를 다시 정리할 것', owner: '한새봄 파트장', owner_inferred: true, due: null, timestamps: [] },
        { task: '인터뷰할 것', owner: 'VP', owner_inferred: true, due: null, timestamps: [] },
      ],
      decisions: [{ text: '출시 범위를 줄인다', decided_by: '서지호 상무', timestamps: [] }],
    });
    const r = mapMinutesJson(raw, withMap() as never);
    expect(r.summary.actionItems[0].owner).toBe('한새봄 파트장');
    expect(r.summary.actionItems[1].owner).toBeNull();
    expect(r.summary.decisions[0].decidedBy).toBe('서지호 상무');
    // empty speakers of a "PM 주요 코멘트 ..." / "CTO 주요 코멘트 ..." topic are filled from the map; others untouched
    expect(r.summary.topics[0].points[0].speaker).toBeNull();
    expect(r.summary.topics[1].points.every((p) => p.speaker === '한새봄 파트장')).toBe(true);
    expect(r.summary.topics[3].points.every((p) => p.speaker === '서지호 상무')).toBe(true);
    expect(r.summary.topics[1].title).toBe('PM 주요 코멘트 · ① 일정의 현실성');
  });

  it('without a map the role sections keep speaker null', () => {
    const r = mapMinutesJson(rawMinutesJson(), input(MINUTES_FIXTURE) as never);
    expect(r.summary.topics.flatMap((t) => t.points).every((p) => p.speaker === null)).toBe(true);
  });

  it('the prompt carries the map', () => {
    const u = buildMinutesUser(withMap() as never);
    expect(u).toContain('<role_map>\nPM = 한새봄 파트장\nCTO = 서지호 상무\n</role_map>');
    expect(buildMinutesUser(input(MINUTES_FIXTURE) as never)).not.toContain('<role_map>');
  });
});
