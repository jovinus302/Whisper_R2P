/** Meeting kind edits: the user's change (undoable), and the rules-only re-decision after speaker names changed. */
import { KINDS_TEMPLATE } from '../kinds/model';
import { readKinds, readUserNames, updateKinds } from '../kinds/store';
import { kindEvidence, ruleKind } from '../kinds/rules';
import type { Transcript } from '../types';
import { normalizeRoot, readMeetingDoc, setMeetingKind, vaultPaths, type KindDecision } from '../vault';
import { serialMeetingOp } from './assignProject';
import { errorMessage, notesConfig, type AppDeps } from './deps';
import { recordingVault, type UndoRecord } from './undo';

/** Sets the kind by hand (removes the auto flag). One serial op; the returned undo record restores the note. */
export function changeMeetingKind(deps: AppDeps, meetingPath: string, kind: string): Promise<{ written: string[]; undo: UndoRecord | null }> {
  return serialMeetingOp(async () => {
    const rec = recordingVault(deps.vault);
    const r = await setMeetingKind(rec.vault, meetingPath, kind);
    return { written: r.written, undo: r.written.length > 0 ? rec.take('유형 변경', deps.now().getTime()) : null };
  });
}

/**
 * Rules only, no model: re-decides an absent or automatic kind after a whole speaker rename / Clova import (titles
 * often show up only once the 화자N labels have names). A manual kind is never touched. Never throws (a failure
 * must not break the rename); calls no serial op. `transcript` is the transcript AFTER the rename.
 */
export async function reRuleMeetingKind(
  deps: Pick<AppDeps, 'vault' | 'settings'>,
  meetingPath: string,
  transcript: Transcript | null,
): Promise<{ written: string[]; decision: KindDecision | null; warning: string | null }> {
  try {
    const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
    const doc = await readMeetingDoc(deps.vault, meetingPath);
    const fm = doc.frontmatter;
    if (fm.meetingKind !== null && !fm.meetingKindAuto) return { written: [], decision: null, warning: null };
    const kinds = await readKinds(deps.vault, root);
    if (kinds.kinds.length === 0) return { written: [], decision: null, warning: null };
    const names = await readUserNames(deps.vault, root, kinds);
    const empty: Transcript = { utterances: [], durationSec: 0, model: '', source: 'import', gaps: [] };
    const rule = ruleKind(kinds.kinds, kindEvidence(transcript ?? empty, fm.attendees), [...names, ...kinds.me]);
    if (rule.kind === null) return { written: [], decision: rule, warning: null };
    const r = await setMeetingKind(deps.vault, meetingPath, rule.kind, { auto: true });
    return { written: r.written, decision: rule, warning: null };
  } catch (e) {
    return { written: [], decision: null, warning: `회의 유형을 다시 판단하지 못했습니다: ${errorMessage(e)}` };
  }
}

/** Creates the kinds note from the template when it is missing (never overwrites) and returns its path. */
export async function ensureKindsNote(deps: AppDeps): Promise<string> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  await updateKinds(deps.vault, root, (text) => (text === null ? { text: KINDS_TEMPLATE, changed: true } : { text, changed: false }));
  return vaultPaths(root).meetingKinds;
}
