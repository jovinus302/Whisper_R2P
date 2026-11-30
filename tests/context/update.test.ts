import { describe, expect, it } from 'vitest';
import { applyContextUpdateToText, buildMeetingContextUpdate } from '../../src/context/update';
import { parseProjectNote, renderNewProjectNote } from '../../src/context/projectNote';
import { BLOCK, actionIdPrefix, findBlock, findBlocks, NoteParseError, emptySummary, replaceBlock } from '../../src/vault';
import type { ActionItem, ContextUpdate } from '../../src/vault';

const NOW = new Date(2026, 10, 30, 15, 0, 0);
const NOTE = '2026-11-30 1400 주간회의';
const CFG = { stateHistoryMax: 10, resolvedRetentionDays: 30 };

const action = (id: string, task: string, over: Partial<ActionItem> = {}): ActionItem => ({
  id, task, owner: '김하늘', ownerInferred: false, due: null, done: false, doneDate: null,
  timestamps: [12, 40], sourceNote: null, resolvedIn: null, history: [], ...over,
});

function upd(over: Partial<ContextUpdate> = {}): ContextUpdate {
  return {
    project: '알파',
    source: { kind: 'meeting', meetingNote: NOTE, meetingDate: '2026-11-30' },
    date: '2026-11-30',
    newState: null,
    addDecisions: [],
    addActions: [],
    resolveActions: [],
    updateActions: [],
    linkMeeting: null,
    ...over,
  };
}

const base = (): string => renderNewProjectNote('알파', new Date(2026, 10, 1, 9, 0, 0));
const apply = (text: string, u: ContextUpdate, cfg = CFG, now = NOW) => applyContextUpdateToText(text, u, cfg, now, 'p.md');
const ctxOf = (text: string) => parseProjectNote('알파', 'p.md', text);
const block = (text: string, name: string) => findBlock(text, name)?.content ?? '';

describe('state', () => {
  it('first state: no history entry, meta records the source', () => {
    const r = apply(base(), upd({ newState: '알파는 시안 검토 중' }));
    expect(r.report.stateChanged).toBe(true);
    const ctx = ctxOf(r.text);
    expect(ctx.state).toBe('알파는 시안 검토 중');
    expect(ctx.stateSource).toBe(NOTE);
    expect(ctx.stateHistory).toEqual([]);
    expect(block(r.text, BLOCK.state)).toContain('"at":"2026-11-30T15:00:00"');
  });

  it('replacing a state always keeps the previous one in history (newest first, ids per day)', () => {
    let text = apply(base(), upd({ newState: '상태 1' })).text;
    text = apply(text, upd({ newState: '상태 2', source: { kind: 'approved', meetingNote: NOTE, adviceId: 'adv-1', analysisId: 'an-1', changeIds: ['r0c1'] } })).text;
    text = apply(text, upd({ newState: '상태 3' })).text;
    const ctx = ctxOf(text);
    expect(ctx.state).toBe('상태 3');
    expect(ctx.stateHistory.map((h) => [h.id, h.text, h.source])).toEqual([
      ['s-20261130-2', '상태 2', 'advice:adv-1'],
      ['s-20261130-1', '상태 1', NOTE],
    ]);
    expect(ctx.stateHistory[0].replacedAt).toBe('2026-11-30T15:00:00');
  });

  it('caps the history to stateHistoryMax, dropping the oldest', () => {
    let text = base();
    for (let i = 1; i <= 5; i++) text = apply(text, upd({ newState: `상태 ${i}` }), { ...CFG, stateHistoryMax: 2 }).text;
    const ctx = ctxOf(text);
    expect(ctx.state).toBe('상태 5');
    expect(ctx.stateHistory.map((h) => h.text)).toEqual(['상태 4', '상태 3']);
    expect(findBlocks(text).map((b) => b.name)).toContain('state-history');
  });

  it('an equal state (whitespace variants) or null changes nothing', () => {
    const text = apply(base(), upd({ newState: '같은 상태' })).text;
    const r = apply(text, upd({ newState: '같은 상태  \n' }));
    expect(r.changed).toBe(false);
    expect(r.report.stateChanged).toBe(false);
    expect(r.text).toBe(text);
    expect(apply(text, upd({ newState: null })).changed).toBe(false);
  });
});

describe('decisions (append-only, de-duplicated)', () => {
  it('appends with provenance and skips duplicates incl. whitespace/punctuation variants', () => {
    const r1 = apply(base(), upd({ addDecisions: [{ text: '베타 출시는 1월로 한다.', analysisId: null }] }));
    const before = block(r1.text, BLOCK.decisions);
    const r2 = apply(
      r1.text,
      upd({
        date: '2026-12-02',
        addDecisions: [
          { text: '베타  출시는 1월로 한다', analysisId: 'an-20261202-1' },
          { text: '  베타 출시는, 1월로 한다!! ', analysisId: null },
          { text: '알파 시안은 2안', analysisId: 'an-20261202-1' },
          { text: '알파 시안은 2안', analysisId: null },
        ],
      }),
    );
    expect(r2.report.decisionsAdded).toBe(1);
    expect(r2.report.decisionsSkippedDuplicate).toBe(3);
    const after = block(r2.text, BLOCK.decisions);
    expect(after.startsWith(before + '\n')).toBe(true);
    expect(ctxOf(r2.text).decisions.map((d) => [d.date, d.text, d.analysisId])).toEqual([
      ['2026-11-30', '베타 출시는 1월로 한다.', null],
      ['2026-12-02', '알파 시안은 2안', 'an-20261202-1'],
    ]);
  });

  it('keeps unparseable existing lines untouched', () => {
    let text = base();
    text = replaceBlock(text, BLOCK.decisions, '- 내가 직접 쓴 줄\n- 2026-11-01 옛 결정 ([[옛 회의]])', { kind: 'error' });
    const r = apply(text, upd({ addDecisions: [{ text: '새 결정', analysisId: null }] }));
    const c = block(r.text, BLOCK.decisions);
    expect(c.startsWith('- 내가 직접 쓴 줄\n- 2026-11-01 옛 결정 ([[옛 회의]])\n- 2026-11-30 새 결정')).toBe(true);
  });
});

describe('actions', () => {
  const withAction = (): string =>
    apply(base(), upd({ addActions: [action('a-20261123-1000-1', '예산표 정리', { due: '2026-12-01' }), action('a-20261123-1000-2', '시안 공유')] })).text;

  it('adds open actions with provenance, drops timestamps, skips existing ids', () => {
    const t1 = withAction();
    const ctx = ctxOf(t1);
    expect(ctx.actions.map((a) => [a.id, a.done, a.sourceNote, a.timestamps])).toEqual([
      ['a-20261123-1000-1', false, NOTE, []],
      ['a-20261123-1000-2', false, NOTE, []],
    ]);
    const r = apply(t1, upd({ addActions: [action('a-20261123-1000-1', '다른 내용'), action('a-20261123-1000-3', '새 일')] }));
    expect(r.report.actionsAdded).toEqual(['a-20261123-1000-3']);
    expect(r.report.actionsSkippedExisting).toEqual(['a-20261123-1000-1']);
    expect(ctxOf(r.text).actions.find((a) => a.id === 'a-20261123-1000-1')?.task).toBe('예산표 정리');
  });

  it('resolve marks done with date, resolvedIn and a history line', () => {
    const r = apply(withAction(), upd({ date: '2026-12-03', resolveActions: [{ id: 'a-20261123-1000-1', evidence: '정리했다고 보고' }] }));
    expect(r.report.actionsResolved).toEqual(['a-20261123-1000-1']);
    const a = ctxOf(r.text).actions.find((x) => x.id === 'a-20261123-1000-1')!;
    expect(a.done).toBe(true);
    expect(a.doneDate).toBe('2026-12-03');
    expect(a.resolvedIn).toBe(NOTE);
    expect(a.history).toEqual([`2026-12-03 완료 처리: 정리했다고 보고 ([[${NOTE}]])`]);
    const content = block(r.text, BLOCK.actions);
    expect(content).toContain('- [x] 예산표 정리');
    expect(content).toContain('✅ 2026-12-03');
    // done items sort after open ones
    expect(content.indexOf('시안 공유')).toBeLessThan(content.indexOf('예산표 정리'));
  });

  it('resolve or update of an unknown or already-done id is reported, nothing written for it', () => {
    const t = apply(withAction(), upd({ resolveActions: [{ id: 'a-20261123-1000-2', evidence: 'x' }] })).text;
    const r = apply(
      t,
      upd({
        resolveActions: [{ id: 'a-20261123-1000-2', evidence: '또' }, { id: 'nope', evidence: 'y' }],
        updateActions: [{ id: 'a-20261123-1000-2', task: '변경', owner: null, ownerInferred: null, due: null, evidence: 'z' }],
      }),
    );
    expect(r.report.unknownActionIds).toEqual(['a-20261123-1000-2', 'nope', 'a-20261123-1000-2']);
    expect(r.report.actionsResolved).toEqual([]);
    expect(r.changed).toBe(false);
  });

  it('update records the old value in history and changes only non-null fields', () => {
    const r = apply(
      withAction(),
      upd({
        date: '2026-12-03',
        updateActions: [{ id: 'a-20261123-1000-1', task: null, owner: '이바다', ownerInferred: false, due: '2026-12-10', evidence: '담당 변경' }],
      }),
    );
    expect(r.report.actionsUpdated).toEqual(['a-20261123-1000-1']);
    const a = ctxOf(r.text).actions.find((x) => x.id === 'a-20261123-1000-1')!;
    expect(a.task).toBe('예산표 정리');
    expect(a.owner).toBe('이바다');
    expect(a.due).toBe('2026-12-10');
    expect(a.history).toHaveLength(1);
    expect(a.history[0]).toBe(`2026-12-03 변경 전: 예산표 정리 — [[김하늘]] 📅 2026-12-01 ([[${NOTE}]])`);
  });

  it('prunes resolved items after 31 days but not at 30, keeps open items and raw lines', () => {
    let text = base();
    const content = [
      '- [x] 31일 전 완료 (출처 [[A]]) ✅ 2026-10-30 ^old-1',
      '내가 적은 메모 줄',
      '- [x] 30일 전 완료 (출처 [[A]]) ✅ 2026-10-31 ^old-2',
      '- [ ] 열린 일 (출처 [[A]]) ^open-1',
    ].join('\n');
    text = replaceBlock(text, BLOCK.actions, content, { kind: 'error' });
    const r = apply(text, upd({ linkMeeting: { date: '2026-11-30', name: NOTE } }));
    expect(r.report.actionsPruned).toEqual(['old-1']);
    const c = block(r.text, BLOCK.actions);
    expect(c).not.toContain('31일 전 완료');
    expect(c).toContain('30일 전 완료');
    expect(c).toContain('내가 적은 메모 줄');
    expect(c).toContain('열린 일');
    expect(c.indexOf('열린 일')).toBeLessThan(c.indexOf('30일 전 완료'));
  });

  it('leaves the actions block byte-identical when nothing touches it', () => {
    const t1 = withAction();
    const before = block(t1, BLOCK.actions);
    const r = apply(t1, upd({ addDecisions: [{ text: '결정', analysisId: null }] }));
    expect(block(r.text, BLOCK.actions)).toBe(before);
  });
});

describe('meetings and frontmatter', () => {
  it('links meetings newest first without duplicates and patches frontmatter', () => {
    let text = apply(base(), upd({ date: '2026-11-23', source: { kind: 'meeting', meetingNote: '2026-11-23 1000 킥오프', meetingDate: '2026-11-23' }, linkMeeting: { date: '2026-11-23', name: '2026-11-23 1000 킥오프' } })).text;
    text = apply(text, upd({ linkMeeting: { date: '2026-11-30', name: NOTE } })).text;
    const dup = apply(text, upd({ linkMeeting: { date: '2026-11-30', name: NOTE } }));
    expect(dup.changed).toBe(false);
    const ctx = ctxOf(text);
    expect(ctx.meetings.map((m) => m.name)).toEqual([NOTE, '2026-11-23 1000 킥오프']);
    expect(ctx.updated).toBe('2026-11-30');
    expect(ctx.lastMeeting).toBe(NOTE);
  });

  it('an older meeting does not move last_meeting back', () => {
    let text = apply(base(), upd({ linkMeeting: { date: '2026-11-30', name: NOTE } })).text;
    text = apply(text, upd({ date: '2026-11-23', source: { kind: 'meeting', meetingNote: '2026-11-23 1000 킥오프', meetingDate: '2026-11-23' }, linkMeeting: { date: '2026-11-23', name: '2026-11-23 1000 킥오프' } })).text;
    expect(ctxOf(text).lastMeeting).toBe(NOTE);
  });

  it('approved updates do not touch last_meeting', () => {
    const r = apply(base(), upd({ source: { kind: 'approved', meetingNote: NOTE, adviceId: 'adv-1', analysisId: 'an-1', changeIds: ['r0c1'] }, addDecisions: [{ text: '결정', analysisId: 'an-1' }] }));
    expect(ctxOf(r.text).lastMeeting).toBeNull();
    expect(ctxOf(r.text).updated).toBe('2026-11-30');
  });
});

describe('invariants', () => {
  it('no-op update returns the identical text', () => {
    const t = base();
    const r = apply(t, upd());
    expect(r.changed).toBe(false);
    expect(r.text).toBe(t);
  });

  it('re-applying the same meeting update is idempotent', () => {
    const u = upd({
      newState: '상태',
      addDecisions: [{ text: '결정 A', analysisId: null }],
      addActions: [action('a-1', '일 하나')],
      linkMeeting: { date: '2026-11-30', name: NOTE },
    });
    const first = apply(base(), u);
    const second = apply(first.text, u);
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it('bytes outside managed blocks and user frontmatter keys are unchanged', () => {
    const user = base().replace('## 용어집\n\n- 용어: 설명', '## 용어집\n\n- 시안: 디자인 초안\r\n- 이모지 🎯  ').replace('## 메모\n', '## 메모\n\n내 메모 ✍️  \n').replace('last_meeting: null\n', 'last_meeting: null\nowner: 팀장\n');
    const r = apply(user, upd({ newState: '상태', addDecisions: [{ text: '결정', analysisId: null }], addActions: [action('a-1', '일')], linkMeeting: { date: '2026-11-30', name: NOTE } }));
    const strip = (t: string): string => {
      let out = t;
      for (const b of findBlocks(t)) out = out.replace(t.slice(t.indexOf(`<!-- r2p:begin ${b.name} -->`), t.indexOf(`<!-- r2p:end ${b.name} -->`)), '');
      return out;
    };
    const outside = (t: string): string => strip(t).replace(/updated: .*\n/, '').replace(/last_meeting: .*\n/, '');
    expect(outside(r.text)).toBe(outside(user));
    expect(r.text).toContain('owner: 팀장');
    expect(r.text).toContain('- 시안: 디자인 초안\r\n- 이모지 🎯  ');
  });

  it('recreates a missing block before the glossary heading', () => {
    const noDecisions = base().replace(/## 결정 로그\n\n<!-- r2p:begin decisions -->\n<!-- r2p:end decisions -->\n\n/, '');
    expect(findBlock(noDecisions, BLOCK.decisions)).toBeNull();
    const r = apply(noDecisions, upd({ addDecisions: [{ text: '결정', analysisId: null }] }));
    expect(ctxOf(r.text).decisions).toHaveLength(1);
    expect(r.text.indexOf('<!-- r2p:begin decisions -->')).toBeLessThan(r.text.indexOf('## 용어집'));
  });

  it('refuses a malformed file', () => {
    const broken = base().replace('<!-- r2p:end state -->', '');
    expect(() => apply(broken, upd({ newState: 'x' }))).toThrow(NoteParseError);
  });
});

describe('buildMeetingContextUpdate', () => {
  it('maps summary and proposal into a meeting update', () => {
    const summary = {
      ...emptySummary(),
      decisions: [{ text: '출시는 1월', decidedBy: '김하늘', timestamps: [70] }],
      actionItems: [action('a-20261130-1400-1', '초안 정리')],
    };
    const u = buildMeetingContextUpdate({
      project: '알파',
      meetingNote: NOTE,
      meetingDate: '2026-11-30',
      summary,
      proposal: { newState: '새 상태', resolveActions: [{ id: 'a-0', evidence: 'e' }], updateActions: [], warnings: [] },
    });
    expect(u.source).toEqual({ kind: 'meeting', meetingNote: NOTE, meetingDate: '2026-11-30' });
    expect(u.date).toBe('2026-11-30');
    expect(u.newState).toBe('새 상태');
    expect(u.addDecisions).toEqual([{ text: '출시는 1월', analysisId: null }]);
    expect(u.addActions.map((a) => a.id)).toEqual(['a-20261130-1400-1']);
    expect(u.resolveActions).toHaveLength(1);
    expect(u.linkMeeting).toEqual({ date: '2026-11-30', name: NOTE });
    const none = buildMeetingContextUpdate({ project: '알파', meetingNote: NOTE, meetingDate: '2026-11-30', summary, proposal: null });
    expect(none.newState).toBeNull();
    expect(none.resolveActions).toEqual([]);
    expect(none.updateActions).toEqual([]);
  });
});

describe('replacesEarlierRun', () => {
  const PFX = actionIdPrefix(NOTE);
  const [A1, A2, A3] = [1, 2, 3].map((n) => `${PFX}-${n}`);
  const OTHER = '2026-11-20 1000 다른회의';
  const earlier = [action(A1, '견적서 발송'), action(A2, '일정표 갱신'), action(A3, '회의록 공유')];
  const seed =(): string => {
    let text = apply(
      base(),
      upd({
        addDecisions: [{ text: '베타 출시는 1월로 한다', analysisId: null }],
        addActions: [action(A1, '견적서 발송'), action(A2, '일정표 갱신'), action(A3, '회의록 공유')],
      }),
    ).text;
    // another meeting decided something similar, and a-3 was touched on the project side
    text = apply(
      text,
      upd({
        source: { kind: 'meeting', meetingNote: OTHER, meetingDate: '2026-11-20' },
        date: '2026-11-20',
        addDecisions: [{ text: '예산은 3월에 다시 본다', analysisId: null }],
      }),
    ).text;
    return text;
  };
  const rerun = (over: Partial<ContextUpdate>) => upd({ replacesEarlierRun: true, ...over });

  it('skips a reworded decision of the same meeting but keeps one from a different meeting', () => {
    const before = seed();
    const same = apply(before, rerun({ addDecisions: [{ text: '베타 출시는 1월로 확정한다', analysisId: null }] }));
    expect(same.report.decisionsAdded).toBe(0);
    expect(same.report.decisionsSkippedDuplicate).toBe(1);
    const other = apply(before, rerun({ addDecisions: [{ text: '예산은 3월에 다시 검토한다', analysisId: null }] }));
    expect(other.report.decisionsAdded).toBe(1);
    // the log is append-only: every old line is still there
    for (const l of block(before, BLOCK.decisions).split('\n')) expect(block(other.text, BLOCK.decisions)).toContain(l);
  });

  it('withdraws untouched open actions that are no longer derived; keeps done and touched ones', () => {
    let text = seed();
    text = apply(text, upd({ resolveActions: [{ id: A2, evidence: '완료 보고' }] })).text;
    text = apply(text, upd({ updateActions: [{ id: A3, task: '회의록 공유하기', owner: null, ownerInferred: null, due: null, evidence: '변경 요청' }] })).text;
    const r = apply(text, rerun({ addActions: [action(A1, '견적서 발송')], withdrawCandidates: earlier }));
    expect(r.report.actionsWithdrawn).toEqual([]);
    const r2 = apply(seed(), rerun({ addActions: [action(A1, '견적서 발송')], withdrawCandidates: earlier }));
    expect(r2.report.actionsWithdrawn).toEqual([A2, A3]);
    expect(ctxOf(r2.text).actions.map((a) => a.id)).toEqual([A1]);
    expect(r2.report.actionsSkippedExisting).toEqual([A1]);
  });

  it('F1: only the earlier run\'s derived, unedited actions are withdrawn (advice, hand-typed and edited ones survive)', () => {
    const advice = `x-20261130-1`;
    let text = seed();
    text = apply(text, upd({ addActions: [action(advice, '승인된 조언 액션')] })).text; // sourceNote = NOTE, no history
    text = apply(text, upd({ addActions: [action('h-1', '손으로 쓴 액션')] })).text;
    // a derived action edited by hand in the project note (task text changed)
    text = text.replace('일정표 갱신', '일정표 갱신 (수정)');
    const r = apply(text, rerun({ addActions: [action(A1, '견적서 발송')], withdrawCandidates: earlier }));
    expect(r.report.actionsWithdrawn).toEqual([A3]);
    expect(ctxOf(r.text).actions.map((a) => a.id).sort()).toEqual([A1, A2, advice, 'h-1'].sort());
    // nothing is withdrawn without candidates
    expect(apply(text, rerun({ addActions: [action(A1, '견적서 발송')] })).report.actionsWithdrawn).toEqual([]);
  });

  it('F2: an earlier id that was pruned by hand is not appended again; brand-new ids are', () => {
    const linked = { date: '2026-11-30', name: NOTE };
    let text = apply(seed(), upd({ linkMeeting: linked })).text;
    text = text.replace(/^- \[ \] 일정표 갱신.*\n/m, '');
    const r = apply(
      text,
      rerun({
        addActions: [action(A1, '견적서 발송'), action(A2, '일정표 갱신'), action(`${PFX}-4`, '새 액션')],
        previousActionIds: [A1, A2, A3],
        linkMeeting: linked,
      }),
    );
    expect(r.report.actionsSkippedExisting).toEqual([A1, A2]);
    expect(r.report.actionsAdded).toEqual([`${PFX}-4`]);
  });

  it('F9: brand-new action ids of a reprocess are held back when a later meeting is already in the project', () => {
    const linked = { date: '2026-11-30', name: NOTE };
    let text = apply(seed(), upd({ linkMeeting: linked })).text;
    // a later meeting became the project's last meeting
    text = apply(
      text,
      upd({
        source: { kind: 'meeting', meetingNote: '2026-12-05 1000 후속회의', meetingDate: '2026-12-05' },
        date: '2026-12-05',
        linkMeeting: { date: '2026-12-05', name: '2026-12-05 1000 후속회의' },
      }),
    ).text;
    const newId = `${PFX}-9`;
    const r = apply(text, rerun({ addActions: [action(A1, '견적서 발송'), action(newId, '쪼개진 새 액션')], previousActionIds: [A1], linkMeeting: linked }));
    expect(r.report.actionsHeldBack).toEqual([newId]);
    expect(r.report.actionsAdded).toEqual([]);
    expect(ctxOf(r.text).actions.map((a) => a.id)).not.toContain(newId);
    // the project's latest meeting behaves as before
    const latest = apply(seed(), rerun({ addActions: [action(newId, '새 액션')], linkMeeting: linked }));
    expect(latest.report.actionsHeldBack).toEqual([]);
    expect(latest.report.actionsAdded).toEqual([newId]);
  });

  it('without the flag nothing is withdrawn and decisions are only exact-deduplicated', () => {
    const r = apply(seed(), upd({ addDecisions: [{ text: '베타 출시는 1월로 확정한다', analysisId: null }], addActions: [action(A1, '견적서 발송')] }));
    expect(r.report.actionsWithdrawn).toEqual([]);
    expect(r.report.decisionsAdded).toBe(1);
    expect(ctxOf(r.text).actions).toHaveLength(3);
  });
});
