import { FakeVault } from '../vault/fakeVault';
import { makeCfg, makeMeta, makeTranscript } from '../llm/fixtures';
import { emptySummary, writeMeetingNotes } from '../../src/vault';
import type { ActionItem, MeetingSummary, NotesConfig, WriteMeetingResult } from '../../src/vault';
import type { MeetingMeta } from '../../src/types';

export const NOW = new Date(2026, 10, 30, 15, 0, 0);
export const ROOT = 'R2P';
/** Automatic project creation is off here: most tests have an empty vault and queue exactly the calls they expect. */
export const CFG: NotesConfig = makeCfg({ rootFolder: ROOT, autoCreateProject: false });

export const action = (id: string, task: string, over: Partial<ActionItem> = {}): ActionItem => ({
  id, task, owner: '김하늘', ownerInferred: false, due: null, done: false, doneDate: null,
  timestamps: [], sourceNote: null, resolvedIn: null, history: [], ...over,
});

export function summaryOf(over: Partial<MeetingSummary> = {}): MeetingSummary {
  return {
    ...emptySummary(),
    summary: ['베타 출시를 1월로 정했다.'],
    decisions: [{ text: '베타 출시는 1월로 한다', decidedBy: '김하늘', timestamps: [70] }],
    actionItems: [action('tmp-1', '초안 정리', { owner: '이바다', due: '2026-12-04', timestamps: [200] })],
    ...over,
  };
}

/** Writes a meeting note (and transcript) through the real vault writer. */
export async function seedMeeting(
  vault: FakeVault,
  over: { meta?: Partial<MeetingMeta>; project?: string; summary?: MeetingSummary | null; now?: Date } = {},
): Promise<WriteMeetingResult> {
  return writeMeetingNotes(vault, ROOT, {
    meta: makeMeta(over.meta),
    transcript: makeTranscript(),
    summary: over.summary === undefined ? summaryOf() : over.summary,
    summaryModel: 'sum-model',
    summaryFailure: over.summary === null ? '실패' : null,
    project: over.project ?? '알파',
    reprocessPath: null,
    force: false,
    people: [],
    saveTranscript: true,
    now: over.now ?? NOW,
  });
}
