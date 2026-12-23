/** Meeting kind edits: the user's change (undoable), and the rules-only re-decision after speaker names changed. */
import { KINDS_TEMPLATE } from '../kinds/model';
import { readKinds, readUserNames, updateKinds } from '../kinds/store';
import { kindEvidence, ruleKind } from '../kinds/rules';
import type { Transcript } from '../types';
import { syncMeetingReviewKind } from '../review/store';
import type { VaultAdapter } from '../types';
import { noteNameFromPath, normalizeRoot, readMeetingDoc, readTranscriptForMeeting, setMeetingKind, vaultPaths, type KindDecision } from '../vault';
import { serialMeetingOp } from './assignProject';
import { errorMessage, notesConfig, type AppDeps } from './deps';
import { recordingVault, type UndoRecord } from './undo';

/**
 * `setMeetingKind` + the meeting's review signal note follows (`meeting_kind`). Write it through the same (recording)
 * vault so an undo restores both. The signal-note part never throws (a kind change must not fail for it).
 */
export async function setMeetingKindWithReview(
  vault: VaultAdapter,
  settings: AppDeps['settings'],
  meetingPath: string,
  kind: string,
  opts?: { auto?: boolean },
): Promise<{ written: string[] }> {
  const r = await setMeetingKind(vault, meetingPath, kind, opts);
  const written = [...r.written];
  if (r.written.length === 0) return { written };
  try {
    const rv = await syncMeetingReviewKind(vault, notesConfig(settings).rootFolder, noteNameFromPath(meetingPath), kind);
    for (const w of rv.written) if (!written.includes(w)) written.push(w);
  } catch {
    /* the meeting note changed; a stale kind on the signal note is corrected by the next review run */
  }
  return { written };
}

/** Sets the kind by hand (removes the auto flag). One serial op; the returned undo record restores the note. */
export function changeMeetingKind(deps: AppDeps, meetingPath: string, kind: string): Promise<{ written: string[]; undo: UndoRecord | null }> {
  return serialMeetingOp(async () => {
    const rec = recordingVault(deps.vault);
    const r = await setMeetingKindWithReview(rec.vault, deps.settings, meetingPath, kind);
    return { written: r.written, undo: r.written.length > 0 ? rec.take('유형 변경', deps.now().getTime()) : null };
  });
}

/** The rule decision of `reRuleMeetingKind` (pure): a guessed attendee list is no evidence, `transcript` may be null. */
export function ruleKindForRename(
  kinds: Parameters<typeof ruleKind>[0],
  me: string[],
  fm: { title: string; attendees: string[]; attendeesInferred: boolean },
  transcript: Transcript | null,
): KindDecision {
  const empty: Transcript = { utterances: [], durationSec: 0, model: '', source: 'import', gaps: [] };
  return ruleKind(kinds, kindEvidence(transcript ?? empty, fm.attendeesInferred ? [] : fm.attendees), me, fm.title);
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
    const rule = ruleKindForRename(kinds.kinds, [...names, ...kinds.me], fm, transcript);
    if (rule.kind === null) return { written: [], decision: rule, warning: null };
    const r = await setMeetingKindWithReview(deps.vault, deps.settings, meetingPath, rule.kind, { auto: true });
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

/**
 * Rules only, no model: after the user changed the title of a meeting whose kind is absent or automatic, a title
 * keyword may now decide the kind. Only a title-keyword match is applied (a speaker/attendee rule or fallback is not
 * replace the earlier decision). Never throws.
 */
export async function reRuleKindAfterTitle(
  deps: Pick<AppDeps, 'vault' | 'settings'>,
  meetingPath: string,
): Promise<{ written: string[]; decision: KindDecision | null }> {
  try {
    const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
    const doc = await readMeetingDoc(deps.vault, meetingPath);
    const fm = doc.frontmatter;
    if (fm.meetingKind !== null && !fm.meetingKindAuto) return { written: [], decision: null };
    const kinds = await readKinds(deps.vault, root);
    const titled = kinds.kinds.filter((k) => (k.titleKeywords ?? []).length > 0);
    if (titled.length === 0) return { written: [], decision: null };
    // evaluated in list order among ALL kinds, so a person-title kind listed earlier still wins
    const names = await readUserNames(deps.vault, root, kinds);
    const empty: Transcript = { utterances: [], durationSec: 0, model: '', source: 'import', gaps: [] };
    const t = await readTranscriptForMeeting(deps.vault, root, doc).catch(() => null);
    const rule = ruleKind(kinds.kinds, kindEvidence(t ?? empty, fm.attendeesInferred ? [] : fm.attendees), [...names, ...kinds.me], fm.title);
    if (rule.kind === null || !rule.reason.startsWith('제목에')) return { written: [], decision: rule };
    if (fm.meetingKind === rule.kind) return { written: [], decision: rule };
    const r = await setMeetingKindWithReview(deps.vault, deps.settings, meetingPath, rule.kind, { auto: true });
    return { written: r.written, decision: rule };
  } catch {
    return { written: [], decision: null };
  }
}
