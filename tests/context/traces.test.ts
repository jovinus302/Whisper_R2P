import { describe, expect, it } from 'vitest';
import { parseProjectNote, renderNewProjectNote } from '../../src/context/projectNote';
import { applyContextUpdateToText } from '../../src/context/update';
import {
  collectMeetingTraces,
  describeTraceRemoval,
  removeMeetingTracesFromText,
  transplantMeetingTracesToText,
  type RemoveTracesReport,
} from '../../src/context/traces';
import { NoteParseError } from '../../src/vault';
import type { ActionItem, ContextUpdate } from '../../src/vault';

const NOW = new Date(2026, 11, 3, 10, 0, 0);
const CFG = { stateHistoryMax: 10, resolvedRetentionDays: 30 };
const M1 = '2026-11-30 1400 주간회의';
const M2 = '2026-12-01 1000 점검회의';
const P = 'p.md';

const action = (id: string, task: string, over: Partial<ActionItem> = {}): ActionItem => ({
  id, task, owner: '김하늘', ownerInferred: false, due: null, done: false, doneDate: null,
  timestamps: [], sourceNote: null, resolvedIn: null, history: [], ...over,
});

function upd(note: string, over: Partial<ContextUpdate> = {}): ContextUpdate {
  const date = note.slice(0, 10);
  return {
    project: '알파',
    source: { kind: 'meeting', meetingNote: note, meetingDate: date },
    date,
    newState: null,
    addDecisions: [],
    addActions: [],
    resolveActions: [],
    updateActions: [],
    linkMeeting: { date, name: note },
    ...over,
  };
}

const apply = (text: string, u: ContextUpdate): string => applyContextUpdateToText(text, u, CFG, NOW, P).text;
const ctxOf = (text: string) => parseProjectNote('알파', P, text);
const remove = (text: string, note: string, reason: 'move' | 'delete' = 'move') =>
  removeMeetingTracesFromText(text, note, reason, CFG, NOW, P);

/** M1 derived two actions and a decision and set the state; M2 added its own action and decision. */
function twoMeetings(): string {
  let t = renderNewProjectNote('알파', new Date(2026, 10, 1, 9, 0, 0));
  t = apply(
    t,
    upd(M1, {
      newState: '상태 하나',
      addDecisions: [{ text: '출시는 1월로 한다', analysisId: null }],
      addActions: [action('a-20261130-1400-1', '초안 정리'), action('a-20261130-1400-2', '예산 확인')],
    }),
  );
  t = apply(
    t,
    upd(M2, {
      addDecisions: [{ text: '예산은 동결한다', analysisId: null }],
      addActions: [action('a-20261201-1000-1', '일정 공유')],
    }),
  );
  return t;
}

describe('collectMeetingTraces', () => {
  it('collects own actions with their project-side state, own decisions and the link', () => {
    let t = twoMeetings();
    t = apply(
      t,
      upd(M2, { resolveActions: [{ id: 'a-20261130-1400-1', evidence: '완료 확인' }], linkMeeting: null }),
    );
    const tr = collectMeetingTraces(t, M1, P);
    expect(tr.actions.map((a) => a.id).sort()).toEqual(['a-20261130-1400-1', 'a-20261130-1400-2']);
    const done = tr.actions.find((a) => a.id === 'a-20261130-1400-1')!;
    expect(done).toMatchObject({ done: true, resolvedIn: M2 });
    expect(done.history).toHaveLength(1);
    expect(tr.decisions.map((d) => d.text)).toEqual(['출시는 1월로 한다']);
    expect(tr.linked).toBe(true);
    expect(collectMeetingTraces(t, '2026-01-01 0900 없는회의', P)).toEqual({ actions: [], decisions: [], linked: false });
  });

  it('keeps the analysis id of a decision', () => {
    const t = apply(
      twoMeetings(),
      upd(M1, { addDecisions: [{ text: '추가 결정', analysisId: 'an-20261201-1' }], linkMeeting: null }),
    );
    expect(collectMeetingTraces(t, M1, P).decisions.find((d) => d.text === '추가 결정')?.analysisId).toBe('an-20261201-1');
  });
});

describe('removeMeetingTracesFromText', () => {
  it('removes own actions, decisions and link; other meetings stay; last_meeting falls back', () => {
    const r = remove(twoMeetings(), M2);
    expect(r.changed).toBe(true);
    expect(r.report).toMatchObject({ actionsRemoved: ['a-20261201-1000-1'], decisionsRemoved: 1, unlinked: true });
    const ctx = ctxOf(r.text);
    expect(ctx.actions.map((a) => a.id).sort()).toEqual(['a-20261130-1400-1', 'a-20261130-1400-2']);
    expect(ctx.decisions.map((d) => d.text)).toEqual(['출시는 1월로 한다']);
    expect(ctx.meetings.map((m) => m.name)).toEqual([M1]);
    expect(ctx.lastMeeting).toBe(M1);
  });

  it('last_meeting becomes null when no link is left', () => {
    const t = apply(renderNewProjectNote('알파', NOW), upd(M1, { addActions: [action('a-20261130-1400-1', '초안')] }));
    const r = remove(t, M1);
    expect(ctxOf(r.text).lastMeeting).toBeNull();
    expect(ctxOf(r.text).meetings).toEqual([]);
  });

  it('reopens an action of another meeting that this meeting completed (link for move, plain name for delete)', () => {
    const base = apply(
      twoMeetings(),
      upd(M2, { resolveActions: [{ id: 'a-20261130-1400-1', evidence: '완료 확인' }], linkMeeting: null }),
    );
    const mv = remove(base, M2, 'move');
    expect(mv.report.actionsReopened).toEqual(['a-20261130-1400-1']);
    const reopened = ctxOf(mv.text).actions.find((a) => a.id === 'a-20261130-1400-1')!;
    expect(reopened).toMatchObject({ done: false, doneDate: null, resolvedIn: null });
    expect(reopened.history.at(-1)).toBe(`2026-12-03 완료 취소: 근거 회의 [[${M2}]]가 다른 프로젝트로 옮겨짐`);
    const del = remove(base, M2, 'delete');
    expect(ctxOf(del.text).actions.find((a) => a.id === 'a-20261130-1400-1')!.history.at(-1)).toBe(
      `2026-12-03 완료 취소: 근거 회의 ‘${M2}’가 삭제됨`,
    );
  });

  it('leaves an action that this meeting changed unchanged and reports it', () => {
    const base = apply(
      twoMeetings(),
      upd(M2, { updateActions: [{ id: 'a-20261130-1400-2', task: '예산 재확인', owner: null, ownerInferred: null, due: null, evidence: '문구 변경' }], linkMeeting: null }),
    );
    const r = remove(base, M2);
    expect(r.report.actionsTouchedLeft).toEqual(['a-20261130-1400-2']);
    expect(ctxOf(r.text).actions.find((a) => a.id === 'a-20261130-1400-2')!.task).toBe('예산 재확인');
  });

  it('restores the previous state when the meeting owns the state', () => {
    let t = twoMeetings();
    t = apply(t, upd(M2, { newState: '상태 둘', linkMeeting: null }));
    const before = ctxOf(t);
    expect(before.stateSource).toBe(M2);
    const r = remove(t, M2, 'move');
    expect(r.report.state).toBe('restored');
    const ctx = ctxOf(r.text);
    expect(ctx.state).toBe('상태 하나');
    expect(ctx.stateSource).toBe(M1);
    expect(ctx.stateHistory).toHaveLength(before.stateHistory.length);
    expect(ctx.stateHistory[0].text).toBe('상태 둘');
    expect(r.text).toContain('되돌린 상태 (이 회의 이동)');
  });

  it('clears the state when it was made by this meeting alone', () => {
    const t = apply(renderNewProjectNote('알파', NOW), upd(M1, { newState: '상태 하나' }));
    const r = remove(t, M1, 'delete');
    expect(r.report.state).toBe('cleared');
    const ctx = ctxOf(r.text);
    expect(ctx.state).toBe('');
    expect(ctx.stateHistory.map((h) => h.text)).toEqual(['상태 하나']);
  });

  it('does not touch a state a later meeting owns, but reports that it may include this meeting', () => {
    let t = twoMeetings();
    t = apply(t, upd(M2, { newState: '상태 둘', linkMeeting: null }));
    const r = remove(t, M1);
    expect(r.report.state).toBe('may-include');
    expect(ctxOf(r.text).state).toBe('상태 둘');
  });

  it('does not bring another removed meeting back: M1, M2 filed, remove M2, then remove M1 clears the state', () => {
    let t = twoMeetings();
    t = apply(t, upd(M2, { newState: '상태 둘', linkMeeting: null }));
    const r2 = remove(t, M2);
    expect(r2.report.state).toBe('restored');
    expect(ctxOf(r2.text).state).toBe('상태 하나');
    const r1 = remove(r2.text, M1);
    expect(r1.report.state).toBe('cleared');
    const ctx = ctxOf(r1.text);
    expect(ctx.state).toBe('');
    expect(ctx.state).not.toBe('상태 둘');
  });

  it('skips a previous entry that came from the same meeting; a second call changes nothing', () => {
    // M2 was reprocessed in place: its older state is in the history; M1 state is older still
    let t = twoMeetings();
    t = apply(t, upd(M2, { newState: '상태 둘 옛', linkMeeting: null }));
    t = apply(t, upd(M2, { newState: '상태 둘 새', linkMeeting: null }));
    const r = remove(t, M2);
    expect(r.report.state).toBe('restored');
    const ctx = ctxOf(r.text);
    expect(ctx.state).toBe('상태 하나');
    expect(ctx.stateSource).toBe(M1);
    const again = remove(r.text, M2);
    expect(again.changed).toBe(false);
    expect(again.report.state).not.toBe('restored');
    // only own-meeting entries before: cleared, not restored to the meeting's own older state
    const solo = apply(apply(renderNewProjectNote('알파', NOW), upd(M2, { newState: '옛' })), upd(M2, { newState: '새', linkMeeting: null }));
    expect(remove(solo, M2).report.state).toBe('cleared');
    expect(ctxOf(remove(solo, M2).text).state).toBe('');
  });

  it('nothing to do -> unchanged; a second call changes nothing; a malformed note throws', () => {
    expect(remove(twoMeetings(), '2026-01-01 0900 없는회의').changed).toBe(false);
    const once = remove(twoMeetings(), M2);
    expect(remove(once.text, M2).changed).toBe(false);
    const restored = remove(apply(twoMeetings(), upd(M2, { newState: '상태 둘', linkMeeting: null })), M2);
    const again = remove(restored.text, M2);
    expect(again.changed).toBe(false);
    expect(again.report.state).toBe('untouched');
    expect(() => remove('<!-- r2p:begin state -->\nnever closed', M1)).toThrow(NoteParseError);
  });
});

describe('transplantMeetingTracesToText', () => {
  it('keeps ids, done and history; skips existing ids and identical decisions; is idempotent', () => {
    const src = apply(
      twoMeetings(),
      upd(M2, { resolveActions: [{ id: 'a-20261130-1400-1', evidence: '완료 확인' }], linkMeeting: null }),
    );
    const traces = collectMeetingTraces(src, M1, P);
    const target = renderNewProjectNote('베타', NOW);
    const r = transplantMeetingTracesToText(target, traces, P);
    expect(r.changed).toBe(true);
    expect(r.actionsAdded.sort()).toEqual(['a-20261130-1400-1', 'a-20261130-1400-2']);
    expect(r.decisionsAdded).toBe(1);
    const ctx = parseProjectNote('베타', P, r.text);
    const done = ctx.actions.find((a) => a.id === 'a-20261130-1400-1')!;
    expect(done).toMatchObject({ done: true, resolvedIn: M2, sourceNote: M1 });
    expect(done.history).toHaveLength(1);
    expect(ctx.meetings).toEqual([]);
    const again = transplantMeetingTracesToText(r.text, traces, P);
    expect(again.changed).toBe(false);
    expect(again.actionsAdded).toEqual([]);
  });
});

describe('describeTraceRemoval', () => {
  const rep = (over: Partial<RemoveTracesReport> = {}): RemoveTracesReport => ({
    actionsRemoved: [],
    decisionsRemoved: 0,
    actionsReopened: [],
    actionsTouchedLeft: [],
    unlinked: false,
    state: 'untouched',
    ...over,
  });

  it('skips zero counts and prints the exact lines', () => {
    expect(describeTraceRemoval('알파', rep(), 'move')).toEqual([]);
    expect(describeTraceRemoval('알파', rep({ unlinked: true }), 'move')).toEqual(['‘알파’에서 이 회의 연결을 뺐습니다.']);
    expect(describeTraceRemoval('알파', rep({ actionsRemoved: ['a', 'b'], decisionsRemoved: 1, unlinked: true }), 'move')).toEqual([
      '‘알파’에서 이 회의의 할 일 2건과 결정 1건을 뺐습니다.',
    ]);
    expect(describeTraceRemoval('알파', rep({ actionsReopened: ['a'] }), 'delete')).toEqual([
      '이 회의를 근거로 완료 처리했던 ‘알파’의 할 일 1건을 다시 열었습니다.',
    ]);
    expect(describeTraceRemoval('알파', rep({ actionsTouchedLeft: ['a', 'b'] }), 'move')).toEqual([
      '이 회의 때문에 내용이 바뀐 ‘알파’의 할 일 2건은 그대로 두었습니다. 프로젝트 화면에서 확인해 주세요.',
    ]);
  });

  it('has one line per state value', () => {
    expect(describeTraceRemoval('알파', rep({ state: 'restored' }), 'move')).toEqual([
      '‘알파’의 프로젝트 상태를 이 회의 이전 상태로 되돌렸습니다. 되돌린 내용은 상태 이력에 남아 있습니다.',
    ]);
    expect(describeTraceRemoval('알파', rep({ state: 'cleared' }), 'move')).toEqual([
      '‘알파’의 프로젝트 상태는 이 회의로만 만들어져 있어 비웠습니다. 내용은 상태 이력에 남아 있습니다.',
    ]);
    expect(describeTraceRemoval('알파', rep({ state: 'may-include' }), 'move')).toEqual([
      '‘알파’의 현재 프로젝트 상태에는 이 회의 내용이 섞여 있을 수 있습니다. 이후 회의가 상태를 이미 바꿔서 자동으로 되돌리지 않았습니다. 프로젝트 화면에서 확인해 주세요.',
    ]);
    expect(describeTraceRemoval('알파', rep({ state: 'untouched' }), 'move')).toEqual([]);
  });
});
