/**
 * Takes the speaker assignment of a Clova Note export for an EXISTING meeting (the plugin's transcript text is kept).
 * Preview is read-only; apply is ONE serial op with ONE byte-snapshot undo record.
 */
import { renameSpeakersInMeetingNotes } from '../context';
import { parseClovaExport, planClovaSpeakers, type BlockKind, type BlockVia, type ClovaSpeakerPlan } from '../share';
import {
  InvalidInputError,
  NotesError,
  ensurePeopleStubs,
  normalizeRoot,
  setMeetingAttendees,
} from '../vault';
import { serialMeetingOp } from './assignProject';
import { notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';
import { trashOrphanStubs } from './people';
import { isWholeRename, markSummaryStale, syncReviewSpeakers } from './speakers';
import { writeTranscriptSpeakers } from './transcriptWrite';
import { recordingVault, type UndoRecord } from './undo';
import { reRuleMeetingKind } from './meetingKind';

export const CLOVA_UNDO_LABEL = '클로바 화자 가져오기';
export const CLOVA_STALE = '그 사이 전사 노트가 바뀌었습니다. 미리 보기를 다시 만들어 주세요.';
export const CLOVA_MOVING = '프로젝트 이동이 끝나지 않았습니다. 먼저 ‘마저 옮기기’로 이동을 마쳐 주세요.';

const NO_TRANSCRIPT = '전사 노트를 찾을 수 없습니다.';

export interface ClovaWeakBlock {
  index: number;
  startSec: number;
  from: string | null;
  final: string | null;
  kind: BlockKind;
  via: BlockVia;
  text: string;
}

export interface ClovaSpeakerPreview {
  meetingPath: string;
  transcriptPath: string;
  /** Raw transcript note the plan was made from (apply refuses when it changed). */
  transcriptText: string;
  plan: ClovaSpeakerPlan;
  attendeesBefore: string[];
  attendeesAfter: string[];
  /** List differs or attendees_inferred is true. */
  attendeesChange: boolean;
  reviewed: boolean;
  dateMismatch: { clova: string; meeting: string } | null;
  /** 'ambiguous' | 'none' | 'unnamed' blocks, transcript order, text one line cut to 40 chars + '…'. */
  weak: ClovaWeakBlock[];
}

export interface ClovaSpeakerApplyResult {
  changed: number;
  renamed: Record<string, string>;
  written: string[];
  peopleCreated: string[];
  /** Untouched People stubs of replaced names that no meeting uses any more (moved to the trash). */
  peopleTrashed: string[];
  warnings: string[];
  undo: UndoRecord;
  /** The note was flagged `summary_stale: speakers` (per-block changes the summary does not know about). */
  summaryStale: boolean;
}

function oneLine(text: string): string {
  const s = Array.from(text.replace(/\s+/g, ' ').trim());
  return s.length > 40 ? `${s.slice(0, 40).join('')}…` : s.join('');
}

export async function previewClovaSpeakers(
  deps: AppDeps,
  meetingPath: string,
  clovaText: string,
): Promise<ClovaSpeakerPreview> {
  if (clovaText.trim() === '') throw new InvalidInputError('클로바 노트 전사문을 붙여넣거나 파일을 골라 주세요.');
  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  if (doc.frontmatter.movingFrom) throw new InvalidInputError(CLOVA_MOVING);
  if (!transcript || !doc.transcriptPath) throw new InvalidInputError(NO_TRANSCRIPT);
  const transcriptText = await deps.vault.read(doc.transcriptPath);
  if (transcriptText === null) throw new InvalidInputError(NO_TRANSCRIPT);

  const c = parseClovaExport(clovaText);
  const r = planClovaSpeakers(
    {
      utterances: transcript.utterances,
      gaps: transcript.gaps,
      durationSec: transcript.durationSec,
      durationEstimated: transcript.source === 'import' || !(transcript.durationSec > 0),
    },
    c,
  );
  if (!r.ok) throw new InvalidInputError(r.reason);
  const plan = r.plan;

  const attendeesBefore = doc.frontmatter.attendees;
  const attendeesAfter = plan.speakers;
  const attendeesChange =
    attendeesBefore.length !== attendeesAfter.length ||
    attendeesBefore.some((n, i) => n !== attendeesAfter[i]) ||
    doc.frontmatter.attendeesInferred;
  const meetingDate = doc.frontmatter.date as string;
  const dateMismatch = c.date && meetingDate && c.date !== meetingDate ? { clova: c.date, meeting: meetingDate } : null;
  const weak: ClovaWeakBlock[] = [];
  for (const b of plan.blocks) {
    if (b.kind !== 'ambiguous' && b.kind !== 'none' && b.kind !== 'unnamed') continue;
    weak.push({
      index: b.index,
      startSec: b.startSec,
      from: b.from,
      final: b.final,
      kind: b.kind,
      via: b.via,
      text: oneLine(transcript.utterances[b.index]?.text ?? ''),
    });
  }
  return {
    meetingPath,
    transcriptPath: doc.transcriptPath,
    transcriptText,
    plan,
    attendeesBefore,
    attendeesAfter,
    attendeesChange,
    reviewed: doc.frontmatter.status === 'reviewed',
    dateMismatch,
    weak,
  };
}

/**
 * ONE `serialMeetingOp`; nothing inside may call another `serialMeetingOp` user. `assignSpeakers` is not called: the
 * transcript is written exactly once with the per-block result.
 */
export function applyClovaSpeakers(deps: AppDeps, preview: ClovaSpeakerPreview): Promise<ClovaSpeakerApplyResult> {
  return serialMeetingOp(async () => {
    const { plan } = preview;
    const rec = recordingVault(deps.vault);
    const d: AppDeps = { ...deps, vault: rec.vault };
    const warnings: string[] = [];

    const { doc, transcript } = await loadMeeting(d, preview.meetingPath);
    if (doc.frontmatter.movingFrom) throw new InvalidInputError(CLOVA_MOVING);
    if (
      !transcript ||
      !doc.transcriptPath ||
      doc.transcriptPath !== preview.transcriptPath ||
      (await d.vault.read(doc.transcriptPath)) !== preview.transcriptText ||
      transcript.utterances.length !== plan.finalSpeakers.length
    ) {
      throw new InvalidInputError(CLOVA_STALE);
    }

    if (plan.changed.length > 0) await writeTranscriptSpeakers(d, doc, transcript, plan.finalSpeakers, CLOVA_STALE);
    // review signals follow the utterance they were said in (renames and per-block changes alike; no model call)
    if (plan.changed.length > 0) warnings.push(...(await syncReviewSpeakers(d, doc.name, transcript, plan.finalSpeakers)).warnings);

    if (Object.keys(plan.rename).length > 0) {
      try {
        await renameSpeakersInMeetingNotes(d.vault, notesConfig(d.settings), preview.meetingPath, plan.rename, deps.now());
      } catch (e) {
        if (!(e instanceof NotesError)) throw e;
        warnings.push(`요약/프로젝트 노트의 화자 이름을 갱신하지 못했습니다: ${e.message}`);
      }
    }

    if (preview.attendeesChange) {
      try {
        await setMeetingAttendees(d.vault, preview.meetingPath, plan.speakers);
      } catch (e) {
        if (!(e instanceof NotesError)) throw e;
        warnings.push(`참석자 목록을 갱신하지 못했습니다: ${e.message}`);
      }
    }

    // A per-block result (not a pure whole-label rename) leaves the summary describing the old speakers.
    let summaryStale = false;
    if (plan.changed.length > 0 && !isWholeRename(transcript.utterances.map((u) => u.speaker), plan.finalSpeakers)) {
      const stale = await markSummaryStale(d, preview.meetingPath);
      if (stale.warning) warnings.push(stale.warning);
      else summaryStale = stale.written.length > 0;
    }

    // Titles often show up only once the labels have names: re-decide an absent/automatic meeting kind (rules only).
    const kind = await reRuleMeetingKind(
      d,
      preview.meetingPath,
      transcript ? { ...transcript, utterances: transcript.utterances.map((u, i) => ({ ...u, speaker: plan.finalSpeakers[i] ?? null })) } : null,
    );
    if (kind.warning) warnings.push(kind.warning);

    const stubs = await ensurePeopleStubs(d.vault, normalizeRoot(notesConfig(d.settings).rootFolder), plan.speakers, deps.now());
    if (stubs.failed.length > 0) warnings.push(`사람 노트를 만들지 못했습니다: ${stubs.failed.join(', ')}`);

    const old = [...Object.keys(plan.rename), ...preview.attendeesBefore.filter((n) => !plan.speakers.includes(n))];
    const orphans = await trashOrphanStubs(d, old, plan.speakers);
    warnings.push(...orphans.warnings);

    const undo = rec.take(CLOVA_UNDO_LABEL, deps.now().getTime());
    return {
      changed: plan.changed.length,
      renamed: plan.rename,
      written: undo.files.map((f) => f.path),
      peopleCreated: stubs.created,
      peopleTrashed: orphans.trashed,
      warnings,
      undo,
      summaryStale,
    };
  });
}
