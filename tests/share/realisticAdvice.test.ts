/**
 * Advice outputs shaped like what the real gateway model returned (quotes copied with "[hh:mm:ss] speaker:" prefixes,
 * decision reversals phrased as a new "변경:" entry, user-stated decisions, extra proposals for a rephrasing), run
 * through adviseOnAnswer -> applyApprovedChanges on synthetic data.
 */
import { describe, expect, it } from 'vitest';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { adviseOnAnswer, proseWithRejections } from '../../src/share/advise';
import { applyApprovedChanges } from '../../src/share/apply';
import { describeDroppedChange, mapAdviceChanges, verifyQuote } from '../../src/share/changes';
import { buildAdviseSystem } from '../../src/share/prompts/advise';
import { readProjectContext } from '../../src/context';
import { readMeetingDoc } from '../../src/vault';
import { adviseInput, analysis, projectCtx, rawChange, transcript } from './fixtures';
import { LATER, ROOT, changedPaths, setupFixture, snapshot, makeAdvice } from './vaultSetup';

const now = new Date(2026, 10, 30, 16, 5, 9);

describe('verifyQuote with model-style quotes', () => {
  it('accepts a quote copied with the timestamp marker and speaker prefix', () => {
    expect(verifyQuote('[00:01:10] 이바다: 베타 출시는 1월로 가야 합니다.', transcript)).toBe(true);
    expect(verifyQuote('이바다: 베타 출시는 1월로 가야 합니다.', transcript)).toBe(true);
  });
  it('accepts a quote spanning two utterances and an elided quote', () => {
    expect(verifyQuote('이바다: 베타 출시는 1월로 가야 합니다. 김하늘: 그럼 그렇게 확정하죠', transcript)).toBe(true);
    expect(verifyQuote('베타 출시는 … 가야 합니다', transcript)).toBe(true);
    expect(verifyQuote('베타 출시는 ... 확정하죠', transcript)).toBe(true);
  });
  it('still rejects text that is not in the transcript, even next to a valid fragment', () => {
    expect(verifyQuote('이바다: 베타 출시는 3월로 가야 합니다.', transcript)).toBe(false);
    expect(verifyQuote('베타 출시는 1월로 … 전혀 없는 문장입니다', transcript)).toBe(false);
    expect(verifyQuote('[00:01:10]', transcript)).toBe(false);
  });
});

describe('mapAdviceChanges leniency and specific reasons', () => {
  const ctx = { revision: 0, analysisId: analysis.id, project: projectCtx, transcript };

  it('accepts an action id typed with brackets/caret/case and falls back to a unique task match', () => {
    const { changes, dropped } = mapAdviceChanges(
      [
        rawChange({ kind: 'resolve_action', action_id: '[A-20261120-1000-1]' }),
        rawChange({ kind: 'update_action', action_id: null, task: '일정표 공유', due: '2026-12-12' }),
      ],
      ctx,
    );
    expect(dropped).toEqual([]);
    expect(changes.map((c) => c.kind)).toEqual(['resolve_action', 'update_action']);
  });

  it('names the unknown id and lists the valid ones', () => {
    const { dropped } = mapAdviceChanges([rawChange({ kind: 'resolve_action', action_id: 'x-1' })], ctx);
    expect(dropped[0].reason).toContain('"x-1"');
    expect(dropped[0].reason).toContain('a-20261120-1000-1');
    expect(describeDroppedChange(dropped[0])).toMatch(/^액션 완료 처리 "x-1": /);
  });

  it('takes decision wording filed under task/new_state, and drops duplicates of the log with the date', () => {
    const { changes, dropped } = mapAdviceChanges(
      [
        rawChange({ kind: 'add_decision', text: null, task: '다크 모드는 2차로 미룬다' }),
        rawChange({ kind: 'add_decision', text: '주간 회의는 월요일에 한다.' }),
        rawChange({ kind: 'add_decision', text: '다크 모드는 2차로 미룬다' }),
      ],
      ctx,
    );
    expect(changes.map((c) => (c.kind === 'add_decision' ? c.text : ''))).toEqual(['다크 모드는 2차로 미룬다']);
    expect(dropped.map((d) => d.reason)).toEqual([
      '같은 결정이 이미 결정 로그에 있음 (2026-11-20)',
      '같은 결정이 이 조언에 중복 제안됨',
    ]);
  });

  it('drops an add_action that is already an open action, naming it', () => {
    const { dropped } = mapAdviceChanges([rawChange({ kind: 'add_action', task: '일정표  공유' })], ctx);
    expect(dropped[0].reason).toBe('같은 액션이 이미 열려 있음 [a-20261120-1000-1]');
  });
});

describe('rejections are surfaced in the advice prose', () => {
  it('appends one line per rejected proposal with its reason', async () => {
    const llm = new FakeLlm([
      jsonResult({
        advice: '본문 조언입니다.',
        changes: [
          rawChange({ kind: 'resolve_action', action_id: 'zz-9', rationale: '끝남' }),
          rawChange({ kind: 'add_decision', text: '새 결정', evidence: [] }),
        ],
      }),
    ]);
    const advice = await adviseOnAnswer(llm, adviseInput(), now);
    expect(advice.changes.map((c) => c.kind)).toEqual(['add_decision']);
    expect(advice.prose.startsWith('본문 조언입니다.')).toBe(true);
    expect(advice.prose).toContain('검증을 통과하지 못해 제외한 제안 1건:');
    expect(advice.prose).toContain('- 액션 완료 처리 "zz-9": action_id "zz-9"가 열린 액션 목록에 없음');
  });

  it('leaves the prose untouched when nothing was rejected', () => {
    expect(proseWithRejections(' 본문 ', [])).toBe('본문');
  });
});

describe('prompt rules that drive real-model behaviour', () => {
  const sys = buildAdviseSystem('ko');
  it('describes the reversal format, grounding in the pasted text, and quote format', () => {
    expect(sys).toContain('"변경:"');
    expect(sys).toContain('Ground every change in the pasted text');
    expect(sys).toContain('do not include the "[hh:mm:ss]" marker');
    expect(sys).toContain('merely rephrases');
  });
});

describe('end to end with realistic outputs (fake LLM, synthetic vault)', () => {
  it('a reversed decision becomes a new "변경:" log line; the old line and the transcript stay untouched', async () => {
    const fx = await setupFixture();
    const reversal = '변경: 베타 출시는 2월로 연기한다 (이전 결정 \'주간 회의는 월요일에 한다\'를 대체)';
    const advice = await makeAdvice(fx, [
      rawChange({
        kind: 'add_decision',
        text: reversal,
        rationale: '사용자가 질문에서 직접 변경을 밝힘',
        evidence: [{ quote: '[00:01:10] 이바다: 베타 출시는 1월로 가야 합니다.', timestamp: '00:01:10' }],
      }),
    ]);
    expect(advice.changes[0].evidence[0].verified).toBe(true);

    // nothing approved -> nothing written
    const before = snapshot(fx.vault);
    const none = await applyApprovedChanges(fx.vault, fx.cfg, advice, [], LATER);
    expect(none.applied).toEqual([]);
    expect(changedPaths(before, fx.vault)).toEqual([]);

    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual(['r0c1']);
    expect(res.skipped).toEqual([]);

    const ctx = await readProjectContext(fx.vault, ROOT, fx.project);
    const texts = ctx?.decisions.map((d) => d.text) ?? [];
    expect(texts).toContain('주간 회의는 월요일에 한다'); // old entry still there
    expect(texts).toContain(reversal);
    expect(texts.indexOf(reversal)).toBeGreaterThan(texts.indexOf('주간 회의는 월요일에 한다'));

    const changed = changedPaths(before, fx.vault);
    expect(changed.some((p) => p.includes('(transcript)') || p === fx.transcriptPath)).toBe(false);
    expect(fx.vault.files.get(fx.transcriptPath as string)).toBe(before.get(fx.transcriptPath as string));
  });

  it('a re-proposed identical decision is skipped with a reason, not silently counted as applied', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [rawChange({ kind: 'add_decision', text: '다크 모드는 2차 릴리스로 미룬다' })]);
    await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    const again = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(again.applied).toEqual([]);
    expect(again.skipped[0].reason).toContain('이미 결정 로그에 있어');
  });

  it('a corrected full summary promotes to the canonical; history keeps the old one; no context write', async () => {
    const fx = await setupFixture();
    const before = await readMeetingDoc(fx.vault, fx.meetingPath);
    const advice = await makeAdvice(fx, [
      rawChange({ kind: 'promote_to_canonical', rationale: '정정된 전체 요약, 전사와 모순 없음' }),
    ]);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual(['r0c1']);
    const after = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(after.canonical?.origin.kind).toBe('promoted');
    expect(after.history.length).toBe(before.history.length + 1);
    expect(after.canonical?.markdown).toContain('베타 출시는 1월로 확정');
  });

  it('rephrasing/off-topic outputs (keep only) change nothing in the vault when approved', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [rawChange({ kind: 'keep_as_analysis', rationale: '정리본의 재서술일 뿐' })]);
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual(['r0c1']);
    expect(changedPaths(before, fx.vault)).toEqual([]);
  });

  it('a proposal that does not match the notes is rejected and the reason reaches the prose', async () => {
    const fx = await setupFixture();
    const llm = new FakeLlm([
      jsonResult({
        advice: '조언',
        changes: [rawChange({ kind: 'update_action', action_id: 'a-19990101-0000-1', due: '2026-12-01' })],
      }),
    ]);
    const advice = await adviseOnAnswer(llm, adviseInput(), now);
    expect(advice.changes).toEqual([]);
    expect(advice.dropped).toHaveLength(1);
    expect(advice.prose).toContain('a-19990101-0000-1');
  });
});
