/**
 * Applies the actions the user approved, in a fixed order, through the existing writers only. Nothing here deletes a
 * meeting, a project or a file. One snapshot undo covers every write of a run.
 *
 * `serialMeetingOp` is ONE global, non-re-entrant queue: each step takes it at most once, and a callback never calls
 * `renameMeetingTitle`, `moveMeetingToProject`, `fixTermsInMeeting` or `serialMeetingOp` itself.
 */
import { ACTION_NOT_FOUND, renameMeetingTitle, setActionDone } from '../app/meetingEdits';
import {
  assignSpeakers,
  deleteGlossaryEntry,
  fixTermsInMeeting,
  moveMeetingToProject,
  notesConfig,
  recordingVault,
  saveGlossaryEntry,
  serialMeetingOp,
  type AppDeps,
  type UndoRecord,
} from '../app';
import { applySummaryEdits, type SummaryEdit } from '../app/summaryEdits';
import { syncSummaryEditToProject, writeContextPack } from '../context';
import type { TermRule } from '../glossary/rule';
import {
  InvalidInputError,
  NotesError,
  UNSORTED_PROJECT,
  correctCanonicalSummary,
  normalizeForCompare,
  normalizeRoot,
  parseMeetingNote,
  projectNotePath,
  rewriteCanonicalSummary,
} from '../vault';
import type { AssistantAction } from './actions';
import type { AssistantProposal } from './propose';
import { currentFingerprint } from './snapshot';

export type ActionOutcome = { id: string; status: 'applied' | 'skipped' | 'failed'; message: string | null };
export interface AssistantApplyResult {
  outcomes: ActionOutcome[];
  written: string[];
  warnings: string[];
  undo: UndoRecord | null;
  /** Path of the meeting after the run (a move may change it). */
  meetingPath: string | null;
  /** Rules (variant -> term) of glossary entries added in this run, for "apply to other meetings". */
  glossaryChanged: TermRule[];
}

export const STALE_MESSAGE = '그 사이 회의 노트가 바뀌었습니다. 다시 요청해 주세요.';
export const UNDO_LABEL = '말로 고치기';

const SUMMARY_EDIT_TYPES = new Set<AssistantAction['type']>([
  'summary_set',
  'summary_edit',
  'summary_remove',
  'decision_add',
  'decision_edit',
  'decision_remove',
  'action_add',
  'action_edit',
  'action_remove',
]);

function failureMessage(e: unknown): string {
  if (e instanceof NotesError) return e.message;
  return `처리하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`;
}

export async function applyAssistantActions(deps: AppDeps, p: AssistantProposal, approvedIds: string[]): Promise<AssistantApplyResult> {
  const ids = new Set(approvedIds);
  const global = p.snapshot.scope === 'global';
  const GLOBAL_OK = new Set<AssistantAction['type']>(['glossary_add', 'glossary_remove']);
  const approved = p.result.actions
    .map((v) => v.action)
    .filter((a) => ids.has(a.id) && a.type !== 'unsupported' && (!global || GLOBAL_OK.has(a.type)));
  const result: AssistantApplyResult = {
    outcomes: [],
    written: [],
    warnings: [],
    undo: null,
    meetingPath: p.snapshot.meeting?.path ?? null,
    glossaryChanged: [],
  };
  if (approved.length === 0) return result;

  // 0. a stale proposal aborts before any write
  const meeting = p.snapshot.meeting;
  if (!global && meeting) {
    if ((await currentFingerprint(deps, meeting.path)) !== meeting.fingerprint) throw new InvalidInputError(STALE_MESSAGE);
  }

  const rec = recordingVault(deps.vault);
  const d: AppDeps = { ...deps, vault: rec.vault };
  const now = (): Date => deps.now();
  const outcomes = new Map<string, ActionOutcome>();
  const written: string[] = [];
  const addWritten = (ps: string[]): void => {
    for (const x of ps) if (!written.includes(x)) written.push(x);
  };
  const say = (a: AssistantAction, status: ActionOutcome['status'], message: string | null = null): void => {
    outcomes.set(a.id, { id: a.id, status, message });
  };
  let path = meeting?.path ?? '';

  /** Runs one step; an error fails every action of the step and the next step still runs. */
  const step = async (actions: AssistantAction[], fn: () => Promise<void>): Promise<void> => {
    if (actions.length === 0) return;
    try {
      await fn();
    } catch (e) {
      const msg = failureMessage(e);
      for (const a of actions) if (!outcomes.has(a.id)) say(a, 'failed', msg);
    }
    for (const a of actions) if (!outcomes.has(a.id)) say(a, 'applied');
  };
  const of = <T extends AssistantAction['type']>(...types: T[]): Extract<AssistantAction, { type: T }>[] =>
    approved.filter((a): a is Extract<AssistantAction, { type: T }> => (types as string[]).includes(a.type));

  // 1. glossary
  const glossary = of('glossary_add', 'glossary_remove');
  for (const a of glossary) {
    await step([a], async () => {
      if (a.type === 'glossary_add') {
        const r = await saveGlossaryEntry(d, { term: a.term, category: a.category, variants: a.variant ? [a.variant] : [] }, 'merge');
        addWritten(r.written);
        if (a.variant) result.glossaryChanged.push({ wrong: a.variant, right: a.term });
      } else {
        addWritten((await deleteGlossaryEntry(d, a.term)).written);
      }
    });
  }
  if (global) return finish();

  // 2. structured summary edits (one write)
  const edits = approved.filter((a): a is SummaryEdit => SUMMARY_EDIT_TYPES.has(a.type) && a.type !== 'unsupported') as SummaryEdit[];
  await step(edits, async () => {
    await serialMeetingOp(async () => {
      // edits are by index: nothing may have changed since the proposal (another op, a sync) before they are read
      if (meeting && (await currentFingerprint(d, path)) !== meeting.fingerprint) throw new InvalidInputError(STALE_MESSAGE);
      const text = await d.vault.read(path);
      if (text === null) throw new InvalidInputError('회의 노트를 찾을 수 없습니다.');
      const doc = parseMeetingNote(path, text);
      const summary = doc.canonical?.format === 'structured' ? doc.canonical.summary : null;
      if (!summary) throw new InvalidInputError('요약이 자유 형식이라 항목 단위로 고칠 수 없습니다.');
      const proj = doc.frontmatter.project;
      const projText =
        proj && proj !== UNSORTED_PROJECT
          ? ((await d.vault.read(projectNotePath(normalizeRoot(notesConfig(d.settings).rootFolder), proj))) ?? '')
          : '';
      const r = applySummaryEdits(summary, edits, { meetingName: doc.name, existingText: `${text}\n${projText}` });
      for (const s of r.skipped) outcomes.set(s.id, { id: s.id, status: 'skipped', message: s.reason });
      if (r.applied.length === 0) return;
      try {
        addWritten((await rewriteCanonicalSummary(d.vault, path, r.summary, now())).written);
      } catch (e) {
        if (e instanceof InvalidInputError && e.message === '바뀐 내용이 없습니다.') {
          for (const id of r.applied) outcomes.set(id, { id, status: 'skipped', message: e.message });
          return;
        }
        throw e;
      }
      try {
        const s = await syncSummaryEditToProject(d.vault, notesConfig(d.settings), path, r.delta, now());
        addWritten(s.written);
        result.warnings.push(...s.warnings);
      } catch (e) {
        if (!(e instanceof NotesError)) throw e;
        result.warnings.push(`프로젝트 노트에 반영하지 못했습니다: ${e.message}`);
      }
    });
  });

  // 3. phrase replacements
  for (const a of of('summary_replace')) {
    await step([a], async () => {
      await serialMeetingOp(async () => {
        try {
          addWritten((await correctCanonicalSummary(d.vault, path, [{ find: a.find, replace: a.replace }], now())).written);
        } catch (e) {
          if (e instanceof InvalidInputError && e.message.includes('정리본에서 찾지 못한 문구')) {
            say(a, 'skipped', '앞의 수정으로 문구가 바뀌어 찾지 못했습니다.');
            return;
          }
          throw e;
        }
        // the context pack embeds the canonical summary
        try {
          const proj = parseMeetingNote(path, (await d.vault.read(path)) ?? '').frontmatter.project;
          if (proj && proj !== UNSORTED_PROJECT) addWritten((await writeContextPack(d.vault, notesConfig(d.settings), proj, now())).written);
        } catch (e) {
          if (!(e instanceof NotesError)) throw e;
          result.warnings.push(`맥락 팩을 갱신하지 못했습니다: ${e.message}`);
        }
      });
    });
  }

  // 4. mark action items done
  for (const a of of('action_done')) {
    await step([a], async () => {
      const r = await serialMeetingOp(async () => {
        const proj = parseMeetingNote(path, (await d.vault.read(path)) ?? '').frontmatter.project;
        return setActionDone(d, { actionId: a.actionId, meetingPath: path, project: proj });
      });
      addWritten(r.written);
      if (!r.meetingUpdated && !r.projectUpdated) {
        say(a, 'skipped', r.warnings[0] ?? ACTION_NOT_FOUND);
      } else {
        for (const w of r.warnings) if (w !== ACTION_NOT_FOUND) result.warnings.push(w);
      }
    });
  }

  // 5. speaker names, all labels in one map
  const renames = of('speaker_rename');
  await step(renames, async () => {
    const map: Record<string, string> = {};
    for (const a of renames) map[a.label] = a.name;
    const r = await serialMeetingOp(() => assignSpeakers(d, path, map));
    addWritten(r.written);
    result.warnings.push(...r.warnings);
    for (const a of renames) if (!(a.label in r.renamed)) say(a, 'skipped', '바꿀 이름이 없습니다.');
  });

  // 6. term fixes in this meeting (takes the queue itself)
  const fixes = of('term_fix');
  await step(fixes, async () => {
    const r = await fixTermsInMeeting(d, path, fixes.map((a) => ({ wrong: a.wrong, right: a.right })), { remember: null, record: false });
    addWritten(r.written);
    result.warnings.push(...r.warnings);
    for (const a of fixes) {
      const hit = r.perRule.find(
        (x) => normalizeForCompare(x.wrong) === normalizeForCompare(a.wrong) && normalizeForCompare(x.right) === normalizeForCompare(a.right),
      );
      if (!hit || hit.count === 0) say(a, 'skipped', '이 회의에서 해당 표기를 찾지 못했습니다.');
    }
  });

  // 7. title (already serialised)
  for (const a of of('title_set')) {
    await step([a], async () => {
      const r = await renameMeetingTitle(d, path, a.title);
      addWritten(r.written);
      result.warnings.push(...r.warnings);
    });
  }

  // 8. project move last (already serialised); the path is taken from its result
  for (const a of of('project_move')) {
    await step([a], async () => {
      const r = await moveMeetingToProject(d, path, a.project);
      addWritten(r.written);
      result.warnings.push(...r.warnings);
      path = r.meetingPath;
    });
  }

  return finish();

  function finish(): AssistantApplyResult {
    const undo = rec.take(UNDO_LABEL, deps.now().getTime());
    const hasUndo = undo.files.length > 0 || undo.trashed.length > 0 || undo.tooLarge;
    result.undo = hasUndo ? undo : null;
    result.written = undo.tooLarge || undo.files.length === 0 ? written : undo.files.map((f) => f.path);
    result.outcomes = approved.map((a) => outcomes.get(a.id) ?? { id: a.id, status: 'applied', message: null });
    result.meetingPath = meeting ? path : null;
    return result;
  }
}
