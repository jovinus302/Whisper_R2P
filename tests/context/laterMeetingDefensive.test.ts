import { describe, expect, it, vi } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import { applyContextUpdate, readProjectContext } from '../../src/context/projectStore';
import { CFG, NOW, ROOT, action } from './helpers';

// The model-side parser already ignores ids it was not shown; this stub proves the pipeline also drops them itself.
vi.mock('../../src/llm/contextUpdate', () => ({
  proposeContextUpdate: async () => ({
    newState: null,
    resolveActions: [{ id: 'a-20261202-1600-1', evidence: '끝' }],
    updateActions: [{ id: 'a-20261202-1600-1', task: '바뀐 업무', owner: null, ownerInferred: null, due: null, evidence: '근거' }],
    warnings: [],
  }),
}));

import { processMeeting } from '../../src/context/pipeline';

const MEETING = `${ROOT}/Meetings/2026/11/2026-11-30 1400 주간회의.md`;

describe("defensive drop of proposals aimed at later meetings' actions", () => {
  it('drops them and warns with the count', async () => {
    const v = new FakeVault();
    const deps = (llm: FakeLlm) => ({ vault: v, llm, config: CFG, now: () => NOW });
    await processMeeting(deps(new FakeLlm([jsonResult(rawSummaryJson())])), { meta: makeMeta({ project: '알파' }), transcript: makeTranscript() });
    const note = '2026-12-02 1600 후속회의';
    await applyContextUpdate(
      v,
      CFG,
      {
        project: '알파',
        source: { kind: 'meeting', meetingNote: note, meetingDate: '2026-12-02' },
        date: '2026-12-02',
        newState: null,
        addDecisions: [],
        addActions: [action('a-20261202-1600-1', '후속 업무 원문', { sourceNote: note })],
        resolveActions: [],
        updateActions: [],
        linkMeeting: { date: '2026-12-02', name: note },
      },
      NOW,
    );
    const r = await processMeeting(deps(new FakeLlm([jsonResult(rawSummaryJson())])), {
      meta: makeMeta(),
      transcript: makeTranscript(),
      reprocessPath: MEETING,
    });
    const later = (await readProjectContext(v, ROOT, '알파'))!.actions.find((a) => a.id === 'a-20261202-1600-1')!;
    expect(later.task).toBe('후속 업무 원문');
    expect(later.done).toBe(false);
    expect(later.history).toEqual([]);
    expect(r.warnings.join('\n')).toContain('이후 회의의 액션 1건에 대한 변경 제안은 적용하지 않았습니다');
  });
});
