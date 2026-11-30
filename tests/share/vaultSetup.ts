/** Builds a realistic FakeVault (meeting + transcript + project note + pack + index) with the real writers. */
import { DEFAULT_SETTINGS } from '../../src/types';
import type { Transcript } from '../../src/types';
import type { Advice, MeetingSummary, NotesConfig } from '../../src/vault';
import {
  emptySummary,
  newAction,
  notesConfigFromSettings,
  readMeetingDoc,
  writeMeetingNotes,
} from '../../src/vault';
import {
  applyContextUpdate,
  buildMeetingContextUpdate,
  ensureProjectNote,
  readProjectContext,
  writeContextPack,
  writeIndex,
} from '../../src/context';
import { attachExternalAnswer } from '../../src/share/attach';
import { mapAdviceChanges, type AdviceChangeJson } from '../../src/share/changes';
import { FakeVault } from '../vault/fakeVault';

export const ROOT = 'R2P';
export const NOW = new Date(2026, 10, 30, 14, 30, 0);
export const LATER = new Date(2026, 10, 30, 16, 0, 0);

export function config(): NotesConfig {
  return notesConfigFromSettings({ ...DEFAULT_SETTINGS, rootFolder: ROOT });
}

export const transcript: Transcript = {
  utterances: [
    { startSec: 5, speaker: '김하늘', text: '알파 일정부터 확인하겠습니다.' },
    { startSec: 70, speaker: '이바다', text: '베타 출시는 1월로 가야 합니다.' },
    { startSec: 130, speaker: '김하늘', text: '그럼 그렇게 확정하죠, 이번 주 안에 일정표를 공유할게요.' },
  ],
  durationSec: 200,
  model: 'test-model',
  source: 'gateway',
  gaps: [],
};

export function baseSummary(): MeetingSummary {
  return {
    ...emptySummary(),
    summary: ['알파 일정을 점검했다.', '베타 출시 시점을 논의했다.'],
    decisions: [{ text: '주간 회의는 월요일에 한다', decidedBy: '김하늘', timestamps: [5] }],
    actionItems: [
      newAction({ id: 'tmp-1', task: '일정표 공유', owner: '김하늘', timestamps: [130] }),
      newAction({ id: 'tmp-2', task: '출시 체크리스트 작성', owner: '이바다', timestamps: [70] }),
    ],
  };
}

export interface Fixture {
  vault: FakeVault;
  cfg: NotesConfig;
  meetingPath: string;
  meetingName: string;
  transcriptPath: string | null;
  project: string;
  analysisId: string;
  projectPath: string | null;
}

/** project === 'Unsorted' creates a meeting without any project note. */
export async function setupFixture(project = '알파'): Promise<Fixture> {
  const vault = new FakeVault();
  const cfg = config();
  const w = await writeMeetingNotes(vault, ROOT, {
    meta: { title: '주간회의', date: '2026-11-30', startTime: '14:00', attendees: ['김하늘', '이바다'], project },
    transcript,
    summary: baseSummary(),
    summaryModel: 'gpt-test',
    summaryFailure: null,
    project,
    reprocessPath: null,
    force: false,
    people: [],
    saveTranscript: true,
    now: NOW,
  });
  let projectPath: string | null = null;
  if (project !== 'Unsorted') {
    const ensured = await ensureProjectNote(vault, ROOT, project, NOW);
    projectPath = ensured.path;
    await applyContextUpdate(
      vault,
      cfg,
      buildMeetingContextUpdate({
        project,
        meetingNote: w.meetingNote,
        meetingDate: '2026-11-30',
        summary: w.summary ?? baseSummary(),
        proposal: { newState: '알파는 베타 연동 대기 중', resolveActions: [], updateActions: [], warnings: [] },
      }),
      NOW,
    );
    await writeContextPack(vault, cfg, project, NOW);
  }
  await writeIndex(vault, cfg, NOW);
  const att = await attachExternalAnswer(vault, {
    meetingPath: w.meetingPath,
    text: '## 요약\n- 베타 출시는 1월로 확정\n- 일정표는 이번 주 공유',
    origin: { kind: 'pasted', source: 'chatgpt', label: null },
    question: '이번 회의를 요약해줘',
    model: null,
    now: NOW,
  });
  vault.writes.length = 0;
  return {
    vault,
    cfg,
    meetingPath: w.meetingPath,
    meetingName: w.meetingNote,
    transcriptPath: w.transcriptPath,
    project,
    analysisId: att.entry.id,
    projectPath,
  };
}

export function rawChange(over: Partial<AdviceChangeJson>): AdviceChangeJson {
  return {
    kind: 'keep_as_analysis',
    rationale: '근거',
    evidence: [],
    text: null,
    task: null,
    owner: null,
    owner_inferred: null,
    due: null,
    action_id: null,
    new_state: null,
    corrections: null,
    ...over,
  };
}

/** Builds an Advice from raw model changes against the CURRENT vault state (as adviseOnAnswer would). */
export async function makeAdvice(fx: Fixture, raws: AdviceChangeJson[], revision = 0): Promise<Advice> {
  const doc = await readMeetingDoc(fx.vault, fx.meetingPath);
  const project = fx.project === 'Unsorted' ? null : await readProjectContext(fx.vault, ROOT, fx.project);
  const { changes, dropped } = mapAdviceChanges(raws, { revision, analysisId: fx.analysisId, project, transcript, canonical: doc.canonical });
  return {
    id: 'adv-20261130150000',
    revision,
    meetingPath: fx.meetingPath,
    meetingNote: doc.name,
    analysisId: fx.analysisId,
    project: project ? project.project : null,
    model: 'gpt-advise',
    createdAt: '2026-11-30T15:00:00',
    prose: '조언 본문',
    changes,
    dropped,
    conversation: [],
  };
}

export function snapshot(vault: FakeVault): Map<string, string> {
  return new Map(vault.files);
}

export function changedPaths(before: Map<string, string>, vault: FakeVault): string[] {
  const out: string[] = [];
  for (const [k, v] of vault.files) if (before.get(k) !== v) out.push(k);
  for (const k of before.keys()) if (!vault.files.has(k)) out.push(k);
  return out.sort();
}

/** Lines present in `after` but not in `before`, and vice versa (multiset-insensitive; good enough for small notes). */
export function lineDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const b = before.split('\n');
  const a = after.split('\n');
  const bs = new Set(b);
  const as = new Set(a);
  return { added: a.filter((l) => !bs.has(l)), removed: b.filter((l) => !as.has(l)) };
}
