import { describe, expect, it } from 'vitest';
import { DEFAULT_KINDS } from '../../src/kinds/model';
import { classifyMeetingKind, type KindClassifyInput } from '../../src/llm/meetingKind';
import { assertStrictSchema } from '../../src/llm/schema';
import { MEETING_KIND_SCHEMA } from '../../src/llm/prompts/meetingKind';
import { SUMMARY_SCHEMA, buildSummarizeUser } from '../../src/llm/prompts/summarize';
import { mapKindGuess, summarizeMeeting, type SummarizeInput } from '../../src/llm/summarize';
import { FakeLlm, jsonResult } from './fakeLlm';
import { makeMeta, makeSelected, makeTranscript, rawSummaryJson } from './fixtures';

const kindInput = (over: Partial<KindClassifyInput> = {}): KindClassifyInput => ({
  kinds: DEFAULT_KINDS,
  title: '주간 점검',
  titleAuto: false,
  date: '2026-11-30',
  attendees: ['김가람'],
  speakers: ['이나래'],
  userName: '홍길순',
  summaryLines: ['출시를 1월로 정했다.', '예산은 다음 주에 확정한다.'],
  model: 'light',
  ...over,
});

const sumInput = (over: Partial<SummarizeInput> = {}): SummarizeInput => ({
  transcript: makeTranscript(),
  meta: makeMeta(),
  context: makeSelected(),
  model: 'sum-model',
  outputLanguage: 'ko',
  ...over,
});

describe('strict schemas', () => {
  it('the summary and kind schemas are strict-compatible', () => {
    expect(() => assertStrictSchema(SUMMARY_SCHEMA)).not.toThrow();
    expect(() => assertStrictSchema(MEETING_KIND_SCHEMA)).not.toThrow();
  });
});

describe('classifyMeetingKind', () => {
  it('sends the summary lines and never a transcript', async () => {
    const llm = new FakeLlm([jsonResult({ kind: '팀장 리뷰', confidence: 'high', reason: '팀장 참석' })]);
    const r = await classifyMeetingKind(llm, kindInput());
    expect(r).toEqual({ kind: '팀장 리뷰', confidence: 'high', reason: '팀장 참석' });
    const user = llm.calls[0].messages.map((m) => m.content).join('\n');
    expect(user).toContain('출시를 1월로 정했다.');
    expect(user).toContain('<meeting_kinds>');
    expect(user).toContain('user_name: 홍길순');
    expect(user).not.toContain('<transcript>');
  });

  it('a name outside the list is dropped', async () => {
    const llm = new FakeLlm([jsonResult({ kind: '없는 유형', confidence: 'high', reason: 'x' })]);
    expect((await classifyMeetingKind(llm, kindInput())).kind).toBeNull();
  });

  it('never throws', async () => {
    const llm = new FakeLlm([new Error('boom')]);
    const r = await classifyMeetingKind(llm, kindInput());
    expect(r.kind).toBeNull();
    expect(r.reason).toContain('boom');
  });

  it('makes no call without a list or a summary', async () => {
    const llm = new FakeLlm([]);
    expect((await classifyMeetingKind(llm, kindInput({ kinds: [] }))).kind).toBeNull();
    expect((await classifyMeetingKind(llm, kindInput({ summaryLines: [' '] }))).kind).toBeNull();
    expect(llm.calls).toHaveLength(0);
  });
});

describe('summarize prompt: meeting kinds', () => {
  it('lists the kinds, or (없음) when there is no list', () => {
    const withKinds = buildSummarizeUser(sumInput({ kinds: DEFAULT_KINDS, userName: '홍길순' }));
    expect(withKinds).toContain('<meeting_kinds>');
    expect(withKinds).toContain('팀장 리뷰');
    expect(withKinds).toContain('user_name: 홍길순');
    const without = buildSummarizeUser(sumInput({ kinds: [] }));
    expect(without).toContain('<meeting_kinds>\n(없음)\n</meeting_kinds>');
    expect(without).toContain('user_name: (없음)');
  });
});

describe('summarizeMeeting kind guess', () => {
  it('a reply without the kind fields validates with one call', async () => {
    const raw = rawSummaryJson() as Record<string, unknown>;
    delete raw.meeting_kind;
    delete raw.meeting_kind_confidence;
    const llm = new FakeLlm([jsonResult(raw)]);
    const r = await summarizeMeeting(llm, sumInput({ kinds: DEFAULT_KINDS }));
    expect(llm.calls).toHaveLength(1);
    expect(r.repaired).toBe(false);
    expect(r.kindGuess).toBeNull();
  });

  it('maps a listed name to the list spelling', async () => {
    const llm = new FakeLlm([jsonResult(rawSummaryJson({ meeting_kind: '팀장  리뷰', meeting_kind_confidence: 'high' }))]);
    const r = await summarizeMeeting(llm, sumInput({ kinds: DEFAULT_KINDS }));
    expect(r.kindGuess).toEqual({ kind: '팀장 리뷰', confidence: 'high' });
  });
});

describe('mapKindGuess', () => {
  it('unknown name gives null and a warning', () => {
    const w: string[] = [];
    expect(mapKindGuess({ meeting_kind: '없는 유형', meeting_kind_confidence: 'high' }, DEFAULT_KINDS, w)).toBeNull();
    expect(w).toHaveLength(1);
  });
  it('an odd confidence becomes low', () => {
    const w: string[] = [];
    const g = mapKindGuess({ meeting_kind: '내부회의', meeting_kind_confidence: 'sure' as never }, DEFAULT_KINDS, w);
    expect(g).toEqual({ kind: '내부회의', confidence: 'low' });
  });
  it('empty name or empty list gives null without a warning', () => {
    const w: string[] = [];
    expect(mapKindGuess({ meeting_kind: '', meeting_kind_confidence: 'low' }, DEFAULT_KINDS, w)).toBeNull();
    expect(mapKindGuess({ meeting_kind: '내부회의', meeting_kind_confidence: 'high' }, [], w)).toBeNull();
    expect(w).toHaveLength(0);
  });
});
