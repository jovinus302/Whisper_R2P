import { describe, expect, it } from 'vitest';
import { buildSummarizeSystem, buildSummarizeUser, SUMMARY_SCHEMA } from '../../src/llm/prompts/summarize';
import { mapSummaryJson, summarizeMeeting, type SummarizeInput } from '../../src/llm/summarize';
import { renderTranscriptForPrompt } from '../../src/llm/promptContext';
import { fitContextToBudget } from '../../src/context/select';
import { LlmCallError, LlmOutputError, renderCanonicalBody } from '../../src/vault';
import { validateJson } from '../../src/llm/schema';
import { FakeLlm, jsonResult } from './fakeLlm';
import { makeMeta, makeSelected, makeTranscript, rawSummaryJson } from './fixtures';

function input(over: Partial<SummarizeInput> = {}): SummarizeInput {
  return {
    transcript: makeTranscript(),
    meta: makeMeta(),
    context: makeSelected(),
    model: 'sum-model',
    outputLanguage: 'ko',
    ...over,
  };
}

describe('summarization prompt assembly', () => {
  it('system prompt keeps the rules that guard faithfulness', () => {
    const s = buildSummarizeSystem('ko');
    expect(s).toContain('가 아니라');
    expect(s).toContain('Decision vs. not-decision');
    expect(s).toContain('Output language: Korean (한국어)');
    expect(buildSummarizeSystem('en')).toContain('Output language: English');
    expect(s).not.toContain('{LANGUAGE}');
  });

  it('guards names: vocative is the listener, people corrections need the full name, attendees only from speakers', () => {
    const s = buildSummarizeSystem('ko');
    expect(s).toContain('identifies the listener,');
    expect(s).toContain('Never name a 화자N speaker from <people>');
    expect(s).toContain('a correction needs the full name');
    expect(s).toContain('only names that appear as speaker names');
    expect(s).toContain('Never add a person only because');
  });

  it('teaches the clarification rule with a generic example from an unrelated domain', () => {
    const s = buildSummarizeSystem('ko');
    expect(s).toContain('school cafeteria');
    expect(s).not.toMatch(/focus/i);
  });

  it('user message carries speaker labels, glossary, people, projects and tagged context', () => {
    const ctx = makeSelected({
      state: '알파는 2차 시안 검토 중',
      glossary: '- 시안: 디자인 초안',
      profile: '나는 알파 팀의 기획자',
      openActions: [
        {
          id: 'a-20261123-1000-1', task: '예산표 정리', owner: '박구름', ownerInferred: false, due: '2026-12-01',
          done: false, doneDate: null, timestamps: [], sourceNote: '2026-11-23 1000 킥오프', resolvedIn: null, history: [],
        },
      ],
      recentMeetings: [{ name: '2026-11-23 1000 킥오프', date: '2026-11-23', text: '## 요약\n- 킥오프 완료' }],
    });
    const u = buildSummarizeUser(input({ context: ctx }));
    expect(u).toContain('title: 주간회의');
    expect(u).toContain('date: 2026-11-30 (월요일)');
    expect(u).toContain('start: 14:00');
    expect(u).toContain('attendees: (없음)');
    expect(u).toContain('<people>\n김하늘\n이바다\n</people>');
    expect(u).toContain('<projects>\n알파\n베타\n</projects>');
    expect(u).toContain('<profile>\n나는 알파 팀의 기획자\n</profile>');
    expect(u).toContain('<glossary>\n- 시안: 디자인 초안\n</glossary>');
    expect(u).toContain('<project_state>\n알파는 2차 시안 검토 중\n</project_state>');
    expect(u).toContain('- [a-20261123-1000-1] 예산표 정리 — 박구름 (기한 2026-12-01) (출처 2026-11-23 1000 킥오프)');
    expect(u).toContain('### 2026-11-23 1000 킥오프');
    expect(u).toContain('[00:00:05] 화자1: 오늘은 알파 일정부터 보겠습니다.');
    expect(u).toContain('[00:01:10] 김하늘: 베타 출시는 1월로 가기로 했습니다.');
    expect(u.indexOf('<context>')).toBeLessThan(u.indexOf('<transcript>'));
  });

  it('keeps the whole transcript when the context budget forces trimming (oldest meeting first)', () => {
    const t = makeTranscript();
    for (let i = 0; i < 300; i++) t.utterances.push({ startSec: 300 + i, speaker: '김하늘', text: `발화 ${i} `.repeat(10) });
    const meetings = [
      { name: '2026-11-23 1000 최근', date: '2026-11-23', text: '가'.repeat(2000) },
      { name: '2026-11-16 1000 이전', date: '2026-11-16', text: '나'.repeat(2000) },
    ];
    const ctx = makeSelected({ state: '상태', recentMeetings: meetings });
    const fitted = fitContextToBudget(ctx, 2600);
    expect(fitted.recentMeetings.map((m) => m.name)).toEqual(['2026-11-23 1000 최근']);
    expect(fitted.trimmed.length).toBeGreaterThan(0);
    const u = buildSummarizeUser(input({ transcript: t, context: fitted }));
    expect(u).toContain(renderTranscriptForPrompt(t));
    expect(u).not.toContain('이전');
  });
});

describe('meeting title', () => {
  it('maps and cleans meeting_title; a missing one gives null', async () => {
    const llm = new FakeLlm([jsonResult(rawSummaryJson({ meeting_title: '"2026-12-03 베타 출시 점검"' }))]);
    expect((await summarizeMeeting(llm, input())).meetingTitle).toBe('베타 출시 점검');
    const generic = new FakeLlm([jsonResult(rawSummaryJson({ meeting_title: '회의' }))]);
    expect((await summarizeMeeting(generic, input())).meetingTitle).toBeNull();
    // a reply without the field (or null) is accepted as is: exactly one call, no repair
    const raw = rawSummaryJson() as Record<string, unknown>;
    delete raw.meeting_title;
    const missing = new FakeLlm([jsonResult(raw)]);
    const r = await summarizeMeeting(missing, input());
    expect(missing.calls).toHaveLength(1);
    expect(r.repaired).toBe(false);
    expect(r.meetingTitle).toBeNull();
    const nul = new FakeLlm([jsonResult(rawSummaryJson({ meeting_title: null }))]);
    expect((await summarizeMeeting(nul, input())).meetingTitle).toBeNull();
    expect(nul.calls).toHaveLength(1);
  });

  it('labels a placeholder title as the file name, and a typed title as the user title', () => {
    const auto = buildSummarizeUser(input({ meta: makeMeta({ title: 'Recording_0412', autoTitle: true }) }));
    expect(auto).toContain('title: (정해지지 않음; 녹음 파일 이름: Recording_0412)');
    const typed = buildSummarizeUser(input({ meta: makeMeta({ title: '직접 정한 제목' }) }));
    expect(typed).toContain('title: 직접 정한 제목 (사용자가 정한 제목)');
  });

  it('the schema requires meeting_title', () => {
    expect(SUMMARY_SCHEMA.required).toContain('meeting_title');
  });
});

describe('summarizeMeeting', () => {
  it('sends model, schema name, no temperature and returns a mapped summary', async () => {
    const llm = new FakeLlm([{ ...jsonResult(rawSummaryJson()), usage: { promptTokens: 100, completionTokens: 50 } }]);
    const r = await summarizeMeeting(llm, input());
    const call = llm.calls[0];
    expect(call.model).toBe('sum-model');
    expect(call.jsonSchema?.name).toBe('meeting_summary');
    expect('temperature' in call).toBe(false);
    expect(call.maxTokens).toBe(16000);
    expect(call.messages[0].role).toBe('system');
    expect(call.messages[1].role).toBe('user');
    expect(r.model).toBe('sum-model');
    expect(r.repaired).toBe(false);
    expect(r.usage).toEqual({ promptTokens: 100, completionTokens: 50 });
    expect(r.summary.decisions[0].timestamps).toEqual([70]);
    expect(renderCanonicalBody(r.summary)).toContain('## 해석 주의');
  });

  it('repairs once and reports repaired', async () => {
    const bad = { ...rawSummaryJson(), summary: 'not an array' };
    const llm = new FakeLlm([jsonResult(bad), jsonResult(rawSummaryJson())]);
    const r = await summarizeMeeting(llm, input());
    expect(r.repaired).toBe(true);
  });

  it('throws typed errors', async () => {
    await expect(summarizeMeeting(new FakeLlm([new Error('x')]), input())).rejects.toBeInstanceOf(LlmCallError);
    const llm = new FakeLlm([jsonResult({}), jsonResult({})]);
    await expect(summarizeMeeting(llm, input())).rejects.toBeInstanceOf(LlmOutputError);
  });

  it('the fixture itself is schema-valid', () => {
    expect(validateJson(SUMMARY_SCHEMA, rawSummaryJson())).toEqual([]);
  });
});

describe('mapSummaryJson', () => {
  it('converts timestamps to seconds and assigns tmp ids', () => {
    const { summary, warnings } = mapSummaryJson(rawSummaryJson(), input());
    expect(warnings).toEqual([]);
    expect(summary.topics[0].timestamps).toEqual([70]);
    expect(summary.clarifications[0].timestamps).toEqual([130]);
    expect(summary.actionItems.map((a) => a.id)).toEqual(['tmp-1']);
    expect(summary.actionItems[0].due).toBe('2026-12-04');
    expect(summary.actionItems[0].ownerInferred).toBe(true);
    expect(summary.actionItems[0].timestamps).toEqual([200]);
  });

  it('drops invalid timestamps with a warning', () => {
    const json = rawSummaryJson({
      decisions: [{ text: '출시는 1월', decided_by: '김하늘', timestamps: ['00:01:10', '99:99:99', 'abc', '05:00:00'] }],
    });
    const { summary, warnings } = mapSummaryJson(json, input());
    expect(summary.decisions[0].timestamps).toEqual([70]);
    expect(warnings.filter((w) => w.startsWith('타임스탬프 무효')).length).toBe(3);
  });

  it('warns when a decision or clarification keeps no timestamp', () => {
    const json = rawSummaryJson({
      decisions: [{ text: '출시는 1월', decided_by: null, timestamps: ['10:00:00'] }],
    });
    const { summary, warnings } = mapSummaryJson(json, input());
    expect(summary.decisions[0].text).toBe('출시는 1월');
    expect(warnings.some((w) => w.includes('근거 타임스탬프 없음'))).toBe(true);
  });

  it('canonicalises names to the People spelling and recomputes newPeople without labels', () => {
    const json = rawSummaryJson({
      decisions: [{ text: '출시는 1월', decided_by: ' 김 하늘 ', timestamps: ['00:01:10'] }],
      action_items: [
        { task: '자료 공유', owner: '박구름', owner_inferred: false, due: null, timestamps: ['00:03:20'] },
        { task: '초안', owner: '화자1', owner_inferred: true, due: null, timestamps: [] },
      ],
      attendees_detected: ['김하늘', '화자2', '최새봄'],
      new_people: ['엉뚱한사람', '박구름'],
    });
    const { summary } = mapSummaryJson(json, input({ meta: makeMeta({ attendees: ['김하늘', '정다온'] }) }));
    expect(summary.decisions[0].decidedBy).toBe('김하늘');
    expect(summary.attendeesDetected).toEqual(['김하늘', '최새봄']);
    // model order first (박구름), then the remaining candidates; labels and known people excluded
    expect(summary.newPeople).toEqual(['박구름', '최새봄', '정다온']);
  });

  it('keeps newProject only when it is not an existing project', () => {
    expect(mapSummaryJson(rawSummaryJson({ new_project: ' 알파 ' }), input()).summary.newProject).toBeNull();
    expect(mapSummaryJson(rawSummaryJson({ new_project: '감마' }), input()).summary.newProject).toBe('감마');
  });

  it('treats placeholder owner strings as no owner and never creates a person for them', () => {
    for (const bad of ['null', ' NULL ', 'None', 'n/a', 'TBD', '없음', '미정', '미지정', '-', '  ']) {
      const json = rawSummaryJson({
        action_items: [{ task: '자료 정리', owner: bad, owner_inferred: false, due: null, timestamps: ['00:03:20'] }],
        attendees_detected: [bad],
        new_people: [bad, '최나래'],
      });
      const { summary } = mapSummaryJson(json, input());
      expect(summary.actionItems[0].owner).toBeNull();
      expect(summary.attendeesDetected).not.toContain(bad.trim());
      expect(summary.newPeople.map((n) => n.toLowerCase())).not.toContain(bad.trim().toLowerCase());
      expect(summary.newPeople.every((n) => n !== '' && n !== '-')).toBe(true);
    }
  });

  it('drops a due date that is only the object of the task, with a warning', () => {
    const json = rawSummaryJson({
      action_items: [
        { task: '발표 일정을 22일로 옮겨 달라고 요청', owner: '김하늘', owner_inferred: false, due: '2026-12-22', timestamps: ['00:03:20'] },
        { task: '12월 22일까지 시안 제출', owner: '이바다', owner_inferred: false, due: '2026-12-22', timestamps: ['00:03:20'] },
        { task: '회의를 12/23으로 변경 요청', owner: null, owner_inferred: false, due: '2026-12-23', timestamps: [] },
        { task: '초안 정리', owner: null, owner_inferred: false, due: '2026-12-04', timestamps: [] },
      ],
    });
    const { summary, warnings } = mapSummaryJson(json, input());
    expect(summary.actionItems.map((a) => a.due)).toEqual([null, '2026-12-22', null, '2026-12-04']);
    expect(warnings.filter((w) => w.startsWith('기한으로 보기 어려운 날짜를 제외함: 2026-12-2')).length).toBe(2);
  });

  it('validates due dates and caps summary lines at 10', () => {
    const json = rawSummaryJson({
      action_items: [{ task: '정리', owner: null, owner_inferred: false, due: '2026-13-45', timestamps: [] }],
      summary: Array.from({ length: 12 }, (_, i) => `요약 ${i + 1}`),
    });
    const { summary, warnings } = mapSummaryJson(json, input());
    expect(summary.actionItems[0].due).toBeNull();
    expect(summary.summary).toHaveLength(10);
    expect(warnings.some((w) => w.includes('요약'))).toBe(true);
  });
});
