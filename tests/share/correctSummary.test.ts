import { describe, expect, it } from 'vitest';
import { InvalidInputError, correctCanonicalSummary, readMeetingDoc } from '../../src/vault';
import type { CanonicalRecord } from '../../src/vault';
import { applyApprovedChanges } from '../../src/share/apply';
import { adviseOnAnswer, proseWithRejections } from '../../src/share/advise';
import { mapAdviceChanges } from '../../src/share/changes';
import { LATER, ROOT, makeAdvice, rawChange, setupFixture, snapshot } from './vaultSetup';
import { adviseInput } from './fixtures';
import type { LlmClient } from '../../src/types';

const FIND = '베타 출시 시점을 논의했다';
const REPLACE = '베타 출시 시점을 1월 셋째 주로 확정했다';
const fix = (find = FIND, replace = REPLACE) =>
  rawChange({ kind: 'correct_summary', corrections: [{ find, replace }] });

describe('correct_summary: apply', () => {
  it('applies a targeted fix, keeps history and everything else byte-identical', async () => {
    const fx = await setupFixture();
    const before = snapshot(fx.vault);
    const docBefore = await readMeetingDoc(fx.vault, fx.meetingPath);
    const advice = await makeAdvice(fx, [fix(), rawChange({ kind: 'keep_as_analysis' })]);
    expect(advice.changes[0].kind).toBe('correct_summary');
    expect(advice.changes[0].label).toContain('정리본 수정');
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual(['r0c1']);

    const doc = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(doc.canonical?.markdown).toContain(REPLACE);
    expect(doc.canonical?.markdown).not.toContain(FIND);
    expect(doc.canonical?.markdown).toBe(docBefore.canonical!.markdown.replace(FIND, REPLACE));
    expect(doc.history).toHaveLength(1);
    expect(doc.history[0].reason).toBe('correct');
    expect(doc.history[0].previous.markdown).toBe(docBefore.canonical?.markdown);
    expect(doc.analyses).toEqual(docBefore.analyses);
    // action ids survive
    const idsBefore = docBefore.canonical!.markdown.match(/\^[\w-]+/g);
    expect(idsBefore && idsBefore.length).toBeGreaterThan(0);
    expect(doc.canonical?.markdown.match(/\^[\w-]+/g)).toEqual(idsBefore);
    expect(doc.canonical?.format).toBe(docBefore.canonical?.format);
    expect(doc.canonical?.summary?.actionItems.map((a) => a.id)).toEqual(
      docBefore.canonical?.summary?.actionItems.map((a) => a.id),
    );
    // transcript and project note untouched
    expect(fx.vault.writes).not.toContain(fx.transcriptPath);
    expect(fx.vault.get(fx.transcriptPath!)).toBe(before.get(fx.transcriptPath!));
    expect(fx.vault.get(`${ROOT}/Projects/알파/알파.md`)).toBe(before.get(`${ROOT}/Projects/알파/알파.md`));
    // only canonical/history block bodies change: every line outside them (and the analyses) is identical
    const oldLines = before.get(fx.meetingPath)!.split(/\r?\n/);
    const newLines = fx.vault.get(fx.meetingPath).split(/\r?\n/);
    const kept = oldLines.filter((l) => !l.includes('베타 출시 시점'));
    for (const l of kept) expect(newLines).toContain(l);
  });

  it('nothing is written without approval', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [fix()]);
    const before = snapshot(fx.vault);
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, [], LATER);
    expect(res.applied).toEqual([]);
    expect(fx.vault.writes).toEqual([]);
    expect(fx.vault.files).toEqual(before);
  });

  it('is skipped when the canonical changed so the fragment is gone', async () => {
    const fx = await setupFixture();
    const advice = await makeAdvice(fx, [fix()]);
    const raw = fx.vault.get(fx.meetingPath).split(FIND).join('다른 문구');
    fx.vault.files.set(fx.meetingPath, raw);
    fx.vault.writes.length = 0;
    const res = await applyApprovedChanges(fx.vault, fx.cfg, advice, ['r0c1'], LATER);
    expect(res.applied).toEqual([]);
    expect(res.skipped[0].reason).toContain('찾지 못한 문구');
    expect(fx.vault.writes).toEqual([]);
  });
});

describe('correct_summary: validation', () => {
  const canon: CanonicalRecord = {
    origin: { kind: 'pipeline', model: 'm', at: '2026-11-30T14:00:00' },
    format: 'markdown',
    markdown: '- 출시는 1월 둘째 주\n- 둘째 주에 리뷰',
    summary: null,
  };
  const ctx = (canonical: CanonicalRecord | null) => ({
    revision: 0,
    analysisId: 'an-1',
    project: null,
    transcript: null,
    canonical,
  });

  it('rejects a fragment not in the summary, naming it', () => {
    const r = mapAdviceChanges([fix('출시는 2월 첫째 주', 'x')], ctx(canon));
    expect(r.changes).toEqual([]);
    expect(r.dropped[0].reason).toContain('출시는 2월 첫째 주');
    expect(r.dropped[0].reason).toContain('찾지 못함');
    const prose = proseWithRejections('조언', r.dropped);
    expect(prose).toContain('출시는 2월 첫째 주');
  });

  it('rejects find === replace, placeholder and absent canonical', () => {
    expect(mapAdviceChanges([fix('출시는 1월', '출시는  1월')], ctx(canon)).dropped[0].reason).toContain('같아');
    const ph: CanonicalRecord = { ...canon, origin: { kind: 'placeholder', reason: 'x', at: '2026-11-30T14:00:00' } };
    expect(mapAdviceChanges([fix('출시는', '개시는')], ctx(ph)).dropped[0].reason).toContain('자리표시자');
    expect(mapAdviceChanges([fix('출시는', '개시는')], ctx(null)).dropped).toHaveLength(1);
  });

  it('replaces all occurrences and says so', () => {
    const r = mapAdviceChanges([fix('둘째 주', '셋째 주')], ctx(canon));
    expect(r.changes).toHaveLength(1);
    const c = r.changes[0];
    expect(c.kind === 'correct_summary' && c.corrections[0].occurrences).toBe(2);
    expect(c.rationale).toContain('2곳');
    expect(c.rationale).toContain('프로젝트 노트');
  });
});

describe('correct_summary: advise integration', () => {
  it('surfaces a rejected correction in the advice prose', async () => {
    const llm: LlmClient = {
      async chat(req: unknown) {
        void req;
        return {
          text: JSON.stringify({
            advice: '일부 수정이 필요합니다.',
            changes: [{ ...fix('존재하지 않는 문구', '다른 문구') }],
          }),
          model: 'm',
          usage: null,
        };
      },
    } as unknown as LlmClient;
    const advice = await adviseOnAnswer(llm, adviseInput(), new Date(2026, 10, 30, 15, 0, 0));
    expect(advice.changes).toEqual([]);
    expect(advice.prose).toContain('존재하지 않는 문구');
  });
});

describe('correctCanonicalSummary (vault)', () => {
  it('refuses a placeholder canonical and an unknown fragment, writing nothing', async () => {
    const { correctCanonicalSummary } = await import('../../src/vault');
    const fx = await setupFixture();
    const before = snapshot(fx.vault);
    await expect(correctCanonicalSummary(fx.vault, fx.meetingPath, [{ find: '없는 문구', replace: 'x' }], LATER)).rejects.toThrow(
      '없는 문구',
    );
    expect(fx.vault.files).toEqual(before);
  });

  it('a history entry written with reason correct parses back', async () => {
    const { correctCanonicalSummary } = await import('../../src/vault');
    const fx = await setupFixture();
    await correctCanonicalSummary(fx.vault, fx.meetingPath, [{ find: FIND, replace: REPLACE }], LATER);
    const doc = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(doc.history.map((h) => h.reason)).toEqual(['correct']);
    expect(doc.warnings).toEqual([]);
  });
});

describe('correctCanonicalSummary: structured result must still parse (M5)', () => {
  it('refuses a replacement that breaks the structured summary and writes nothing', async () => {
    const fx = await setupFixture();
    const before = snapshot(fx.vault);
    const doc = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(doc.canonical?.format).toBe('structured');
    await expect(
      correctCanonicalSummary(fx.vault, fx.meetingPath, [{ find: '## 결정사항', replace: '' }], LATER),
    ).rejects.toBeInstanceOf(InvalidInputError);
    expect(fx.vault.get(fx.meetingPath)).toBe(before.get(fx.meetingPath));
  });
});
