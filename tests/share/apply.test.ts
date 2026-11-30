import { describe, expect, it } from 'vitest';
import { ApprovalError, readMeetingDoc } from '../../src/vault';
import { applyContextUpdate, readProjectContext } from '../../src/context';
import { applyApprovedChanges } from '../../src/share/apply';
import type { Advice } from '../../src/vault';
import { LATER, ROOT, lineDiff, makeAdvice, rawChange, setupFixture, snapshot } from './vaultSetup';

const indexPath = `${ROOT}/00 Context/Index.md`;
const packPath = `${ROOT}/Projects/알파/알파 - context pack.md`;
const projectPath = `${ROOT}/Projects/알파/알파.md`;

function find(advice: Advice, kind: string): string {
  const c = advice.changes.find((x) => x.kind === kind);
  if (!c) throw new Error(`no change of kind ${kind}`);
  return c.id;
}

describe('applyApprovedChanges', () => {
  it('unknown id -> ApprovalError and zero writes', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [rawChange({ kind: 'add_decision', text: '새 결정' })]);
    const before = snapshot(fx.vault);
    await expect(applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1', 'r9c9'], LATER)).rejects.toThrow(ApprovalError);
    expect(fx.vault.writes).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });

  it('empty approval -> zero writes, nothing applied', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [
      rawChange({ kind: 'add_decision', text: '새 결정' }),
      rawChange({ kind: 'promote_to_canonical' }),
    ]);
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, [], LATER);
    expect(res).toEqual({ applied: [], skipped: [], written: [], context: null, warnings: [] });
    expect(fx.vault.writes).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });

  it('approving one add_decision changes exactly that and regenerates the pack', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [
      rawChange({ kind: 'add_decision', text: '베타 출시는 1월로 확정' }),
      rawChange({ kind: 'add_action', task: '출시 공지 작성', owner: '김하늘' }),
      rawChange({ kind: 'update_state', new_state: '알파는 1월 출시 준비 중' }),
      rawChange({ kind: 'promote_to_canonical' }),
    ]);
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, [find(advice, 'add_decision')], LATER);

    expect(res.applied).toEqual(['r0c1']);
    expect(res.skipped).toEqual([]);
    // Index.md is only rewritten when its rendered content changes (a new decision does not change it)
    expect(fx.vault.writes).toEqual([projectPath, packPath]);
    expect(res.written).toEqual([projectPath, packPath]);
    expect(res.context?.decisionsAdded).toBe(1);

    // only the project note and pack differ; meeting, transcript, index untouched
    for (const [path, content] of before) {
      if ([projectPath, packPath].includes(path)) continue;
      expect(fx.vault.files.get(path), path).toBe(content);
    }
    const diff = lineDiff(before.get(projectPath)!, fx.vault.get(projectPath));
    expect(diff.removed).toEqual([]);
    expect(diff.added).toHaveLength(1);
    expect(diff.added[0]).toContain('베타 출시는 1월로 확정');
    expect(diff.added[0]).toContain(`추가 분석 ${fx.analysisId}`);
    const ctx = await readProjectContext(fx.vault, ROOT, '알파');
    expect(ctx?.state).toBe('알파는 베타 연동 대기 중');
    expect(ctx?.actions.map((a) => a.task)).not.toContain('출시 공지 작성');
  });

  it('applies a subset (decision + resolve) and not the unapproved rest', async () => {
    const fx = await setupFixture();
    const pre = await readProjectContext(fx.vault, ROOT, '알파');
    const target = pre!.actions.find((a) => a.task === '일정표 공유')!;
    const advice = await makeAdvice(fx, [
      rawChange({ kind: 'add_decision', text: '일정표는 금요일까지 공유' }),
      rawChange({ kind: 'add_action', task: '출시 공지 작성', owner: '김하늘' }),
      rawChange({ kind: 'resolve_action', action_id: target.id, rationale: '회의에서 공유 완료 확인' }),
      rawChange({ kind: 'update_state', new_state: '알파는 1월 출시 준비 중' }),
    ]);
    const res = await applyApprovedChanges(
      fx.vault,
      fx.cfg,
      advice,
      [find(advice, 'resolve_action'), find(advice, 'add_decision'), find(advice, 'add_decision')],
      LATER,
    );
    expect(res.applied.sort()).toEqual(['r0c1', 'r0c3']);
    expect(fx.vault.writes).toEqual([projectPath, packPath, indexPath]);
    const ctx = await readProjectContext(fx.vault, ROOT, '알파');
    expect(ctx?.decisions.map((d) => d.text)).toContain('일정표는 금요일까지 공유');
    expect(ctx?.actions.find((a) => a.id === target.id)).toMatchObject({ done: true, doneDate: '2026-11-30' });
    expect(ctx?.actions.map((a) => a.task)).not.toContain('출시 공지 작성');
    expect(ctx?.state).toBe('알파는 베타 연동 대기 중');
    expect(ctx?.stateHistory).toEqual([]);
  });

  it('approving an add_action creates an x- id; update_state keeps history', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [
      rawChange({ kind: 'add_action', task: '출시 공지 작성', owner: '김하늘', due: '2026-12-10' }),
      rawChange({ kind: 'update_state', new_state: '알파는 1월 출시 준비 중' }),
    ]);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1', 'r0c2'], LATER);
    expect(res.applied).toEqual(['r0c1', 'r0c2']);
    const ctx = await readProjectContext(fx.vault, ROOT, '알파');
    expect(ctx?.actions.find((a) => a.task === '출시 공지 작성')).toMatchObject({ id: 'x-20261130-1', due: '2026-12-10' });
    expect(ctx?.state).toBe('알파는 1월 출시 준비 중');
    expect(ctx?.stateHistory).toHaveLength(1);
    expect(ctx?.stateHistory[0].text).toBe('알파는 베타 연동 대기 중');
  });

  it('skips a resolve whose action was resolved meanwhile', async () => {
    const fx = await setupFixture();
    const pre = await readProjectContext(fx.vault, ROOT, '알파');
    const target = pre!.actions.find((a) => a.task === '일정표 공유')!;
    const advice = await makeAdvice(fx, [rawChange({ kind: 'resolve_action', action_id: target.id })]);
    // someone resolves it in the meantime
    await applyContextUpdate(
      fx.vault,
      fx.cfg,
      {
        project: '알파',
        source: { kind: 'meeting', meetingNote: fx.meetingName, meetingDate: '2026-11-30' },
        date: '2026-11-30',
        newState: null,
        addDecisions: [],
        addActions: [],
        resolveActions: [{ id: target.id, evidence: '이미 완료' }],
        updateActions: [],
        linkMeeting: null,
      },
      LATER,
    );
    fx.vault.writes.length = 0;
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual([]);
    expect(res.skipped).toEqual([{ id: 'r0c1', reason: '이미 처리되었거나 없는 액션' }]);
    expect(fx.vault.writes).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });

  it('promote replaces the canonical, keeps history and never writes the transcript', async () => {
    const fx = await setupFixture();
    const before = snapshot(fx.vault);
    const docBefore = await readMeetingDoc(fx.vault, fx.meetingPath);
    const advice = await makeAdvice(fx, [
      rawChange({ kind: 'promote_to_canonical' }),
      rawChange({ kind: 'add_decision', text: '승인하지 않은 결정' }),
    ]);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, [find(advice, 'promote_to_canonical')], LATER);
    expect(res.applied).toEqual(['r0c1']);
    expect(fx.vault.writes[0]).toBe(fx.meetingPath);
    expect(fx.vault.writes.slice(1).every((w) => w === indexPath)).toBe(true);

    const doc = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(doc.canonical?.markdown).toBe('## 요약\n- 베타 출시는 1월로 확정\n- 일정표는 이번 주 공유');
    expect(doc.canonical?.origin.kind).toBe('promoted');
    expect(doc.history).toHaveLength(1);
    expect(doc.history[0].previous.markdown).toBe(docBefore.canonical?.markdown);
    expect(doc.analyses).toEqual(docBefore.analyses);

    expect(fx.transcriptPath).not.toBeNull();
    expect(fx.vault.get(fx.transcriptPath!)).toBe(before.get(fx.transcriptPath!));
    expect(fx.vault.writes).not.toContain(fx.transcriptPath);
    expect(fx.vault.get(projectPath)).toBe(before.get(projectPath));
    expect(fx.vault.get(packPath)).toBe(before.get(packPath));
  });

  it('keep_as_analysis is applied as a no-op without writes', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [rawChange({ kind: 'keep_as_analysis' })]);
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual(['r0c1']);
    expect(res.written).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });

  it('Unsorted advice makes no context writes (even for a hand-made context change)', async () => {
    const fx = await setupFixture('Unsorted');
    const advice = await makeAdvice(fx, [rawChange({ kind: 'add_decision', text: '결정' }), rawChange({ kind: 'keep_as_analysis' })]);
    expect(advice.project).toBeNull();
    expect(advice.changes.map((c) => c.kind)).toEqual(['keep_as_analysis']);
    // a hand-forged change that bypassed mapping is still refused at apply time
    const forged: Advice = {
      ...advice,
      changes: [
        ...advice.changes,
        { id: 'r0c9', kind: 'add_decision', label: 'x', rationale: '', evidence: [], text: '몰래 추가' },
      ],
    };
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, forged, ['r0c9', 'r0c1'], LATER);
    expect(res.applied).toEqual(['r0c1']);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].id).toBe('r0c9');
    expect(fx.vault.writes).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });

  it('skips context changes when the project note is gone', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [rawChange({ kind: 'add_decision', text: '결정' })]);
    fx.vault.files.delete(projectPath);
    fx.vault.writes.length = 0;
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.skipped).toEqual([{ id: 'r0c1', reason: '프로젝트 노트 없음' }]);
    expect(fx.vault.writes).toEqual([]);
  });

  it('re-applying the same decision is idempotent (skipped with a specific reason, nothing written)', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [rawChange({ kind: 'add_decision', text: '베타 출시는 1월로 확정' })]);
    await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    fx.vault.writes.length = 0;
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual([]);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].reason).toContain('이미 결정 로그에 있어');
    expect(fx.vault.writes).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });
});
