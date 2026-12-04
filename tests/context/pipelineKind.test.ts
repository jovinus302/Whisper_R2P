import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import { runMeetingPipeline, type NotesDeps, type ReusedSummary } from '../../src/context/pipeline';
import { setMeetingKind } from '../../src/vault';
import { parseKinds } from '../../src/kinds/model';
import type { Transcript } from '../../src/types';
import { CFG, NOW, ROOT } from './helpers';

const MEETING = `${ROOT}/Meetings/2026/11/2026-11-30 1400 주간회의.md`;
const KINDS = parseKinds(null);

const summaryResp = (over: Record<string, unknown> = {}) => jsonResult(rawSummaryJson(over));
const ctxResp = () => jsonResult({ resolved: [], updated: [], new_state: '상태' });
const deps = (vault: FakeVault, llm: FakeLlm): NotesDeps => ({ vault, llm, config: CFG, now: () => NOW });

const named = (speakers: string[]): Transcript => ({
  utterances: speakers.map((speaker, i) => ({ startSec: i * 30, speaker, text: `${speaker}의 발언입니다. 일정을 확인합니다.` })),
  durationSec: 300,
  model: 'm',
  source: 'gateway',
  gaps: [],
});

const base = (over: Record<string, unknown> = {}) => ({
  meta: makeMeta({ project: '알파' }),
  kinds: KINDS,
  userNames: ['홍길순'],
  ...over,
});

describe('pipeline: meeting kind', () => {
  it('a rule decides: written as automatic and the prompt asks for no guess', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp(), ctxResp()]);
    const r = await runMeetingPipeline(deps(v, llm), { ...base(), transcript: named(['김가람 팀장', '이나래']) });
    expect(r.kind?.kind).toBe('팀장 리뷰');
    expect(r.kind?.method).toBe('rule');
    const text = v.get(MEETING) ?? '';
    expect(text).toContain('meeting_kind: 팀장 리뷰');
    expect(text).toContain('meeting_kind_auto: true');
    expect(JSON.stringify(llm.calls[0].messages)).toContain('<meeting_kinds>\\n(없음)\\n</meeting_kinds>');
  });

  it('plain names fall back to 내부회의', async () => {
    const v = new FakeVault();
    const r = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp(), ctxResp()])), { ...base(), transcript: named(['김가람', '이나래']) });
    expect(r.kind?.kind).toBe('내부회의');
    expect(v.get(MEETING)).toContain('meeting_kind: 내부회의');
  });

  it('speaker labels: the model guess is used when confident', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp({ meeting_kind: '파트장 리뷰', meeting_kind_confidence: 'high' }), ctxResp()]);
    const r = await runMeetingPipeline(deps(v, llm), { ...base(), transcript: makeTranscript() });
    expect(JSON.stringify(llm.calls[0].messages)).toContain('파트장 리뷰: 파트장');
    expect(r.kind?.method).toBe('llm');
    expect(v.get(MEETING)).toContain('meeting_kind: 파트장 리뷰');
  });

  it('speaker labels: a low-confidence guess leaves the kind unset', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp({ meeting_kind: '파트장 리뷰', meeting_kind_confidence: 'low' }), ctxResp()]);
    const r = await runMeetingPipeline(deps(v, llm), { ...base(), transcript: makeTranscript() });
    expect(r.kind?.method).toBe('none');
    expect(v.get(MEETING)).not.toContain('meeting_kind:');
  });

  it('a manual kind is kept on reprocess', async () => {
    const v = new FakeVault();
    const first = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp(), ctxResp()])), { ...base(), transcript: named(['김가람', '이나래']) });
    await setMeetingKind(v, first.meeting.meetingPath, '그룹장 리뷰', { auto: false });
    const r = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      ...base({ meta: makeMeta({ project: undefined }) }),
      transcript: named(['김가람 팀장']),
      reprocessPath: first.meeting.meetingPath,
    });
    expect(r.kind?.method).toBe('kept');
    expect(v.get(MEETING)).toContain('meeting_kind: 그룹장 리뷰');
    expect(v.get(MEETING)).not.toContain('meeting_kind_auto: true');
  });

  it('an automatic kind is recomputed on reprocess', async () => {
    const v = new FakeVault();
    const first = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp(), ctxResp()])), { ...base(), transcript: named(['김가람', '이나래']) });
    const r = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      ...base({ meta: makeMeta({ project: undefined }) }),
      transcript: named(['김가람 팀장']),
      reprocessPath: first.meeting.meetingPath,
    });
    expect(r.kind?.kind).toBe('팀장 리뷰');
    expect(v.get(MEETING)).toContain('meeting_kind: 팀장 리뷰');
    expect(v.get(MEETING)).toContain('meeting_kind_auto: true');
  });

  it('a reused summary applies its stored guess; without one the rule result stands', async () => {
    let stored: ReusedSummary | null = null;
    const v = new FakeVault();
    await runMeetingPipeline(deps(v, new FakeLlm([summaryResp({ meeting_kind: '팀장 리뷰', meeting_kind_confidence: 'high' }), ctxResp()])), {
      ...base(),
      transcript: makeTranscript(),
      onSummary: async (s) => {
        stored = s;
      },
    });
    expect(stored!.kindGuess).toEqual({ kind: '팀장 리뷰', confidence: 'high' });
    const v2 = new FakeVault();
    const llm = new FakeLlm([ctxResp()]);
    const r = await runMeetingPipeline(deps(v2, llm), { ...base(), transcript: makeTranscript(), reuse: stored });
    expect(r.kind?.kind).toBe('팀장 리뷰');
    const old = { ...(stored as unknown as ReusedSummary) };
    delete (old as { kindGuess?: unknown }).kindGuess;
    const v3 = new FakeVault();
    const r3 = await runMeetingPipeline(deps(v3, new FakeLlm([ctxResp()])), { ...base(), transcript: makeTranscript(), reuse: old });
    expect(r3.kind?.method).toBe('none');
  });

  it('summary failure: the rule result is still written', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([new Error('down'), new Error('down'), new Error('down')]);
    const r = await runMeetingPipeline(deps(v, llm), { ...base(), transcript: named(['김가람 팀장', '이나래']) });
    expect(r.summaryError).not.toBeNull();
    expect(v.get(MEETING)).toContain('meeting_kind: 팀장 리뷰');
  });

  it('feature off without kinds: nothing is written', async () => {
    const v = new FakeVault();
    const r = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: named(['김가람 팀장']),
    });
    expect(r.kind).toBeNull();
    expect(v.get(MEETING)).not.toContain('meeting_kind');
  });
});
