/**
 * The only path from pasted/asked content into the canonical summary, project context and index.
 * Applies exactly the changes whose ids the user approved, after re-validating them against fresh vault state.
 */
import type { VaultAdapter } from '../types';
import type { ActionItem, Advice, ApplyResult, NotesConfig, ProposedChange } from '../vault';
import {
  ApprovalError,
  InvalidInputError,
  NoteNotFoundError,
  UNSORTED_PROJECT,
  VaultWriteError,
  normalizeForCompare,
  normalizeRoot,
  correctCanonicalSummary,
  promoteAnalysisToCanonical,
  readMeetingDoc,
} from '../vault';
import {
  applyContextUpdate,
  readProjectContext,
  writeContextPack,
  writeIndex,
} from '../context';
import { changesToContextUpdate, isContextChange } from './changes';

const STALE_ACTION = '이미 처리되었거나 없는 액션';

export async function applyApprovedChanges(
  vault: VaultAdapter,
  cfg: NotesConfig,
  advice: Advice,
  approvedIds: string[],
  now: Date,
): Promise<ApplyResult> {
  const ids = Array.from(new Set(approvedIds));
  const known = new Set(advice.changes.map((c) => c.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new ApprovalError(unknown);

  const result: ApplyResult = { applied: [], skipped: [], written: [], context: null, warnings: [] };
  if (ids.length === 0) return result;

  const wanted = new Set(ids);
  const approved = advice.changes.filter((c) => wanted.has(c.id));
  const skip = (c: ProposedChange, reason: string): void => {
    result.skipped.push({ id: c.id, reason });
  };

  const promote = approved.find((c) => c.kind === 'promote_to_canonical');
  const correct = approved.find((c) => c.kind === 'correct_summary');
  const keeps = approved.filter((c) => c.kind === 'keep_as_analysis');
  let contextChanges = approved.filter(isContextChange);

  // ---- re-read fresh state
  let promoteOk = false;
  if (promote) {
    let analysisExists = false;
    try {
      const doc = await readMeetingDoc(vault, advice.meetingPath);
      analysisExists = doc.analyses.some((a) => a.id === advice.analysisId);
    } catch (e) {
      if (!(e instanceof NoteNotFoundError)) throw e;
    }
    if (analysisExists) promoteOk = true;
    else skip(promote, '대상 분석 또는 회의 노트를 찾을 수 없음');
  }

  if (correct && promote) {
    skip(correct, '기준 정리본으로 승격과 함께 적용할 수 없음 (승격이 정리본 전체를 교체함)');
  }
  const correctWanted = correct && !promote ? correct : undefined;

  let projectCtx = null as Awaited<ReturnType<typeof readProjectContext>>;
  if (contextChanges.length > 0) {
    if (!advice.project || advice.project === UNSORTED_PROJECT) {
      for (const c of contextChanges) skip(c, '미분류 회의라 프로젝트 맥락에 반영할 수 없음');
      contextChanges = [];
    } else {
      projectCtx = await readProjectContext(vault, normalizeRoot(cfg.rootFolder), advice.project);
      if (!projectCtx) {
        for (const c of contextChanges) skip(c, '프로젝트 노트 없음');
        contextChanges = [];
      }
    }
  }
  if (projectCtx) {
    const open = new Map<string, ActionItem>(projectCtx.actions.filter((a) => !a.done).map((a) => [a.id, a]));
    const loggedDecisions = new Set(projectCtx.decisions.map((d) => normalizeForCompare(d.text)));
    contextChanges = contextChanges.filter((c) => {
      if (c.kind === 'add_decision' && loggedDecisions.has(normalizeForCompare(c.text))) {
        skip(c, '같은 결정이 이미 결정 로그에 있어 건너뜀 (변경이면 "변경: …" 문구로 다시 제안)');
        return false;
      }
      if ((c.kind === 'resolve_action' || c.kind === 'update_action') && !open.has(c.actionId)) {
        skip(c, STALE_ACTION);
        return false;
      }
      return true;
    });
  }

  // ---- writes
  const written: string[] = [];
  const fail = (e: unknown): never => {
    if (e instanceof VaultWriteError) {
      throw new VaultWriteError(e.path, [...written, ...e.written], e.cause);
    }
    throw e;
  };

  const appliedIds = new Set<string>();
  let promoted = false;
  let contextChanged = false;

  if (promote && promoteOk) {
    try {
      const r = await promoteAnalysisToCanonical(vault, advice.meetingPath, advice.analysisId, now);
      written.push(...r.written);
      promoted = r.written.length > 0;
      appliedIds.add(promote.id);
    } catch (e) {
      fail(e);
    }
  }

  if (correctWanted && correctWanted.kind === 'correct_summary') {
    try {
      const r = await correctCanonicalSummary(vault, advice.meetingPath, correctWanted.corrections, now);
      written.push(...r.written);
      promoted = true;
      appliedIds.add(correctWanted.id);
    } catch (e) {
      if (e instanceof InvalidInputError) skip(correctWanted, e.message);
      else if (e instanceof NoteNotFoundError) skip(correctWanted, '회의 노트를 찾을 수 없음');
      else fail(e);
    }
  }

  if (projectCtx && contextChanges.length > 0) {
    const update = changesToContextUpdate(advice, contextChanges, projectCtx, now);
    if (update) {
      try {
        const r = await applyContextUpdate(vault, cfg, update, now);
        written.push(...r.written);
        contextChanged = r.changed;
        result.context = r.report;
        const unknownIds = new Set(r.report.unknownActionIds);
        for (const c of contextChanges) {
          if ((c.kind === 'resolve_action' || c.kind === 'update_action') && unknownIds.has(c.actionId)) {
            skip(c, STALE_ACTION);
          } else {
            appliedIds.add(c.id);
          }
        }
        if (r.report.decisionsSkippedDuplicate > 0) {
          result.warnings.push(`이미 기록된 결정 ${r.report.decisionsSkippedDuplicate}건은 중복이라 건너뜀`);
        }
        if (contextChanged) {
          const pack = await writeContextPack(vault, cfg, advice.project as string, now);
          written.push(...pack.written);
        }
      } catch (e) {
        fail(e);
      }
    }
  }

  if (promoted || contextChanged) {
    try {
      const idx = await writeIndex(vault, cfg, now);
      written.push(...idx.written);
    } catch (e) {
      fail(e);
    }
  }

  for (const k of keeps) appliedIds.add(k.id);

  result.applied = approved.filter((c) => appliedIds.has(c.id)).map((c) => c.id);
  result.written = written;
  return result;
}
