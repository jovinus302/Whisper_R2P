/**
 * ONLY writer of meeting and transcript notes. All meeting-note writes go through the private
 * commitMeetingNote, which enforces: well-formed markers, history before canonical replacement,
 * and byte preservation outside managed blocks.
 */
import type { MeetingMeta, Transcript, VaultAdapter } from '../types';
import { shouldLinkOwner, actionIdPrefix, assignActionIds, carryOverDone, maxActionIndex } from './actions';
import {
  BLOCK,
  appendEntryText,
  findBlock,
  findBlocks,
  parseEntries,
  prependEntryText,
  replaceBlock,
} from './blocks';
import type { MissingBlockPlacement } from './blocks';
import type {
  AnalysisEntry,
  AttachResult,
  CanonicalRecord,
  HistoryEntry,
  HistoryReason,
  MeetingDoc,
  MeetingRef,
  MeetingSummary,
  PromoteResult,
  WriteMeetingInput,
  WriteMeetingResult,
} from './model';
import {
  CanonicalLockedError,
  InvalidInputError,
  NoteNotFoundError,
  NoteParseError,
  NotesError,
  PIPELINE_VERSION,
  SPEAKER_LABEL_RE,
  UNSORTED_PROJECT,
  VaultWriteError,
} from './model';
import {
  parseCanonicalBlockContent,
  parseMeetingNote,
  renderAnalysisEntry,
  renderCanonicalBlockContent,
  renderHistoryEntry,
  renderNewMeetingNote,
} from './meetingNote';
import { normalizeForCompare, normalizeText } from './markdown';
import { summaryNeedsNames } from './speakerLabels';
import { ensurePeopleStubs } from './people';
import {
  joinPath,
  meetingBaseName,
  meetingNotePath,
  noteNameFromPath,
  normalizeRoot,
  personNotePath,
  sanitizeFileName,
  transcriptNotePath,
  transcriptNoteName,
  versionedTranscriptNoteName,
  withCollisionSuffix,
} from './paths';
import { normalizeSummary, parseCanonicalBody, renderCanonicalBody } from './summaryMarkdown';
import { normalizeMinutesText, parseTranscriptNote, renderTranscriptNote, sameTranscript } from './transcriptNote';
import { compactDate, localDate, localDateTime } from './time';
import { parseFrontmatter, patchFrontmatter } from './yaml';
import { formatTermFix, parseTermFix, type TermRule } from '../glossary/rule';
import { unwikilink } from './paths';
import type { YamlValue } from './yaml';

const ANALYSES_PLACEMENT: MissingBlockPlacement = { kind: 'before-heading', heading: '정리 이력', ownHeading: '추가 분석' };
const HISTORY_PLACEMENT: MissingBlockPlacement = { kind: 'before-heading', heading: '메모', ownHeading: '정리 이력' };
const CANONICAL_PLACEMENT: MissingBlockPlacement = { kind: 'after-title' };

// ---------------------------------------------------------------- helpers

function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

async function ensureParent(vault: VaultAdapter, path: string): Promise<void> {
  const p = parentOf(path);
  if (p !== '') await vault.mkdirp(p);
}

/** Next '<prefix>-N' number: 1 + highest N already used in `content` ('"id":"<prefix>-N"'). */
function nextEntryNumber(content: string, prefix: string): number {
  const re = new RegExp(`"id":"${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)"`, 'g');
  let max = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) max = Math.max(max, Number(m[1]));
  return max + 1;
}

function removeBlockContents(text: string): string {
  const spans = findBlocks(text);
  let out = '';
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.contentStart);
    pos = s.contentEnd;
  }
  return out + text.slice(pos);
}

function bodyWithoutFrontmatter(text: string): string {
  const fm = parseFrontmatter(text);
  return fm.present ? fm.body : text;
}

function isSubstantive(record: CanonicalRecord | null): record is CanonicalRecord {
  return record !== null && record.origin.kind !== 'placeholder';
}

function blockContentOf(text: string, name: string): string | null {
  const b = findBlock(text, name);
  return b ? b.content : null;
}

function historyCount(text: string): number {
  const c = blockContentOf(text, BLOCK.history);
  if (c === null) return 0;
  const r = parseEntries(c, 0);
  return r.entries.length + r.broken.length;
}

/**
 * The single function that writes a meeting note. Asserts invariants I3 and I4 on (oldText -> newText)
 * before touching the vault.
 */
async function commitMeetingNote(vault: VaultAdapter, path: string, newText: string, oldText: string | null): Promise<void> {
  const newBlocks = findBlocks(newText, path); // refuses to write a malformed file
  if (oldText !== null) {
    const oldBlocks = findBlocks(oldText, path);
    // I4: bytes outside blocks (and outside frontmatter) unchanged, when the block set is unchanged.
    const sameSet =
      oldBlocks.length === newBlocks.length && oldBlocks.every((b) => newBlocks.some((n) => n.name === b.name));
    if (sameSet) {
      if (removeBlockContents(bodyWithoutFrontmatter(oldText)) !== removeBlockContents(bodyWithoutFrontmatter(newText))) {
        throw new NotesError('write', `${path}: refusing to write; text outside managed blocks would change`);
      }
    }
    // I3: canonical replaced -> history must grow by exactly one entry (unless old was absent/placeholder).
    const oldCanon = blockContentOf(oldText, BLOCK.canonical);
    const newCanon = blockContentOf(newText, BLOCK.canonical);
    if (oldCanon !== null && oldCanon.trim() !== '' && oldCanon !== newCanon) {
      const oldRecord = parseCanonicalBlockContent(oldCanon);
      if (oldRecord === null) {
        throw new NoteParseError(path, 'canonical block is unparseable; refusing to replace it without history');
      }
      if (isSubstantive(oldRecord) && historyCount(newText) !== historyCount(oldText) + 1) {
        throw new NotesError('write', `${path}: refusing to replace the canonical summary without a history entry`);
      }
    }
  }
  try {
    await ensureParent(vault, path);
    await vault.write(path, newText);
  } catch (e) {
    throw new VaultWriteError(path, [], e);
  }
}

function placeholderMarkdown(reason: string): string {
  const r = reason.replace(/\s*[\r\n]+\s*/g, ' ').trim() || '알 수 없는 오류';
  return `요약을 생성하지 못했습니다: ${r}\n\n전사 노트를 확인하거나 다시 정리를 실행하세요.`;
}

/** Replace the canonical block, pushing the old canonical to the front of history when substantive. */
function replaceCanonicalInText(
  text: string,
  oldCanonical: CanonicalRecord | null,
  newRecord: CanonicalRecord,
  reason: HistoryReason,
  now: Date,
): { text: string; historyId: string | null } {
  let out = text;
  let historyId: string | null = null;
  if (isSubstantive(oldCanonical)) {
    const prefix = `h-${compactDate(localDate(now))}`;
    const existing = blockContentOf(out, BLOCK.history) ?? '';
    historyId = `${prefix}-${nextEntryNumber(existing, prefix)}`;
    const entry: HistoryEntry = {
      id: historyId,
      replacedAt: localDateTime(now),
      reason,
      previous: oldCanonical,
    };
    out = replaceBlock(out, BLOCK.history, prependEntryText(existing, renderHistoryEntry(entry)), HISTORY_PLACEMENT);
  }
  out = replaceBlock(out, BLOCK.canonical, renderCanonicalBlockContent(newRecord), CANONICAL_PLACEMENT);
  return { text: out, historyId };
}

function assertCanonicalParseable(path: string, text: string, doc: MeetingDoc): void {
  const c = blockContentOf(text, BLOCK.canonical);
  if (c !== null && c.trim() !== '' && doc.canonical === null) {
    throw new NoteParseError(path, 'canonical block is unparseable; refusing to replace it');
  }
}

async function readText(vault: VaultAdapter, path: string): Promise<string> {
  const text = await vault.read(path);
  if (text === null) throw new NoteNotFoundError(path);
  return text;
}

// ---------------------------------------------------------------- name resolution

export async function resolveMeetingName(
  vault: VaultAdapter,
  root: string,
  meta: MeetingMeta,
): Promise<{ name: string; adoptTranscript: boolean }> {
  const r = normalizeRoot(root);
  const base = meetingBaseName(meta);
  for (let k = 1; k <= 99; k++) {
    const name = withCollisionSuffix(base, k);
    const meetingExists = await vault.exists(meetingNotePath(r, name));
    const tPath = transcriptNotePath(r, name);
    const transcriptExists = await vault.exists(tPath);
    if (!meetingExists && !transcriptExists) return { name, adoptTranscript: false };
    if (!meetingExists && transcriptExists && meta.fingerprint) {
      const t = await vault.read(tPath);
      if (t !== null) {
        const fp = parseFrontmatter(t).data.fingerprint;
        if (fp !== undefined && fp !== null && String(fp) === meta.fingerprint) return { name, adoptTranscript: true };
      }
    }
  }
  throw new InvalidInputError(`no free meeting name for "${base}" (99 collisions)`);
}

// ---------------------------------------------------------------- writeMeetingNotes

function realNames(names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const t = n.trim();
    if (t !== '' && !SPEAKER_LABEL_RE.test(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

function withFinalIds(summary: MeetingSummary, prefix: string, start: number): MeetingSummary {
  const n = normalizeSummary(summary);
  return { ...n, actionItems: n.actionItems.map((a, i) => ({ ...a, id: `${prefix}-${start + i}` })) };
}

export async function writeMeetingNotes(vault: VaultAdapter, root: string, input: WriteMeetingInput): Promise<WriteMeetingResult> {
  const r = normalizeRoot(root);
  const { meta, transcript, now } = input;
  const warnings: string[] = [];

  // ---------------- phase 1: compute, no writes
  let name: string;
  let meetingPath: string;
  let adopt = false;
  let existingText: string | null = null;
  let existingDoc: MeetingDoc | null = null;
  if (input.reprocessPath !== null) {
    meetingPath = input.reprocessPath;
    existingText = await readText(vault, meetingPath);
    existingDoc = parseMeetingNote(meetingPath, existingText);
    name = existingDoc.name;
    if (existingDoc.frontmatter.status === 'reviewed' && !input.force) throw new CanonicalLockedError(meetingPath);
    assertCanonicalParseable(meetingPath, existingText, existingDoc);
  } else {
    const resolved = await resolveMeetingName(vault, r, meta);
    name = resolved.name;
    adopt = resolved.adoptTranscript;
    meetingPath = meetingNotePath(r, name);
  }

  const prefix = actionIdPrefix(name);
  let summary: MeetingSummary | null;
  if (!input.summary) summary = null;
  else if (existingText !== null && existingDoc !== null) {
    // Re-derived actions keep the ids of the earlier run (same task) so the project note does not collect copies.
    const n = normalizeSummary(input.summary);
    const prior = [...(existingDoc.canonical?.summary?.actionItems ?? []), ...(input.priorActions ?? [])];
    summary = { ...n, actionItems: carryOverDone(assignActionIds(n.actionItems, prior, prefix, maxActionIndex(existingText, prefix) + 1), prior) };
  } else summary = withFinalIds(input.summary, prefix, 1);

  const minutes = meta.sourceKind === 'minutes';
  let attendees = realNames(meta.attendees);
  let attendeesInferred = false;
  if (attendees.length === 0 && summary && minutes) {
    // minutes: already restricted to the document's own attendee line (no roles, no guesses)
    attendees = realNames(summary.attendeesDetected);
  } else if (attendees.length === 0 && summary) {
    // only a person who really spoke (a real, non-화자N speaker label) is listed; a name merely read inside an
    // utterance (addressed, mentioned, "arrived") is not evidence of presence
    const spoke = new Set(
      transcript.utterances.map((u) => normalizeForCompare((u.speaker ?? '').replace(/^\[\[|\]\]$/g, '').trim())),
    );
    attendees = realNames(summary.attendeesDetected).filter((n) => spoke.has(normalizeForCompare(n)));
    attendeesInferred = attendees.length > 0;
  }

  const at = localDateTime(now);
  const canonical: CanonicalRecord = summary
    ? {
        origin: { kind: 'pipeline', model: input.summaryModel, at, ...(minutes ? { source: 'minutes' as const } : {}) },
        format: 'structured',
        markdown: renderCanonicalBody(summary),
        summary,
      }
    : input.verbatimMarkdown !== undefined
      ? {
          origin: { kind: 'pipeline', model: 'verbatim', at, source: 'minutes', mode: 'verbatim' },
          format: 'markdown',
          markdown: normalizeMinutesText(input.verbatimMarkdown),
          summary: null,
        }
      : {
          origin: { kind: 'placeholder', reason: input.summaryFailure ?? '알 수 없는 오류', at },
          format: 'markdown',
          markdown: placeholderMarkdown(input.summaryFailure ?? ''),
          summary: null,
        };

  const durationMin = meta.durationMin !== undefined && meta.durationMin > 0 ? meta.durationMin : Math.round(transcript.durationSec / 60);
  const metaWithDuration: MeetingMeta = { ...meta, durationMin: durationMin > 0 ? durationMin : undefined };

  let transcriptPath: string | null = null;
  let transcriptText: string | null = null;
  let transcriptReused = false;
  let transcriptName: string | null = null;
  let transcriptChange: WriteMeetingResult['transcriptChange'] = 'none';
  let linkTranscript = false;
  let previousTranscripts: string[] | null = null;
  if (existingDoc === null && input.saveTranscript) {
    transcriptName = transcriptNoteName(name);
    transcriptPath = transcriptNotePath(r, name);
    if (adopt) {
      transcriptReused = true;
    } else {
      transcriptText = renderTranscriptNote({
        name: transcriptName,
        meetingName: name,
        title: meta.title,
        date: meta.date,
        transcript,
        fingerprint: meta.fingerprint ?? null,
      });
      transcriptChange = 'created';
    }
  } else if (existingDoc !== null) {
    transcriptPath = existingDoc.transcriptPath;
    const current = await readTranscriptForMeeting(vault, r, existingDoc);
    let version = 0; // 0 = write nothing
    if (current !== null) {
      if (!sameTranscript(current, transcript)) version = 2;
    } else if (input.saveTranscript) {
      version = 1;
    }
    if (version > 0) {
      // Folder of the versioned note: next to the linked transcript, else by the note's date (a renamed meeting note
      // may no longer start with a date).
      const dateM = /^(\d{4})-(\d{2})-\d{2}/.exec(existingDoc.frontmatter.date || '');
      const dir =
        existingDoc.transcriptPath !== null
          ? parentOf(existingDoc.transcriptPath)
          : dateM
            ? joinPath(r, 'Transcripts', dateM[1], dateM[2])
            : null;
      if (dir === null) {
        warnings.push('전사 버전을 저장하지 못했습니다 (전사 노트 위치를 알 수 없음)');
      } else {
        const pathOf = (k: number): string => joinPath(dir, `${versionedTranscriptNoteName(name, k)}.md`);
        // An unlinked note of this very transcript (left by a failed commit) is linked instead of writing another.
        let k = version;
        let orphanMatches = false;
        while (await vault.exists(pathOf(k))) {
          const orphan = await vault.read(pathOf(k));
          if (orphan !== null) {
            try {
              if (sameTranscript(parseTranscriptNote(orphan), transcript)) {
                orphanMatches = true;
                break;
              }
            } catch {
              /* unreadable: not a match */
            }
          }
          k++;
        }
        transcriptName = versionedTranscriptNoteName(name, k);
        transcriptPath = pathOf(k);
        linkTranscript = true;
        if (!orphanMatches) {
          transcriptText = renderTranscriptNote({
            name: transcriptName,
            meetingName: name,
            title: existingDoc.frontmatter.title || meta.title,
            date: existingDoc.frontmatter.date || meta.date,
            transcript,
            fingerprint: meta.fingerprint ?? existingDoc.frontmatter.fingerprint ?? null,
          });
        }
        transcriptChange = current !== null ? 'new-version' : 'created';
        if (current !== null && existingDoc.frontmatter.transcript !== null) {
          const fmPrev = parseFrontmatter(existingText ?? '').data['previous_transcripts'];
          previousTranscripts = [
            ...(Array.isArray(fmPrev) ? fmPrev.map((x) => String(x)) : []),
            `[[${existingDoc.frontmatter.transcript}]]`,
          ];
        }
      }
    }
  }

  const speakersFlag = summary !== null && summaryNeedsNames(transcript) ? ('generic' as const) : undefined;
  let meetingText: string;
  const transcription = `${transcript.source}:${transcript.model}`;
  if (existingText === null || existingDoc === null) {
    meetingText = renderNewMeetingNote({
      name,
      meta: metaWithDuration,
      project: input.project,
      suggestedProject: input.suggestedProject,
      meetingKind: input.meetingKind,
      titleAuto: input.titleAuto,
      projectAuto: input.projectAuto,
      attendees,
      attendeesInferred,
      transcriptName,
      transcription,
      summaryModel: input.summaryModel,
      summarySpeakers: speakersFlag,
      canonical,
    });
  } else {
    const replaced = replaceCanonicalInText(existingText, existingDoc.canonical, canonical, 'reprocess', now);
    const updates: Array<[string, YamlValue | undefined]> = [
      ['summary_model', input.summaryModel],
      ['pipeline_version', PIPELINE_VERSION],
    ];
    if (linkTranscript && transcriptName !== null) {
      updates.push(
        ['transcript', `[[${transcriptName}]]`],
        ['transcription', transcription],
        ['duration_min', metaWithDuration.durationMin],
      );
      if (previousTranscripts !== null) updates.push(['previous_transcripts', previousTranscripts]);
    }
    if (meta.sourceFile) updates.push(['source_file', meta.sourceFile]);
    if (existingDoc.frontmatter.project !== input.project) {
      updates.push(['project', input.project === UNSORTED_PROJECT ? UNSORTED_PROJECT : `[[${input.project}]]`]);
      if (input.projectAuto && input.project !== UNSORTED_PROJECT) updates.push(['project_auto', true]);
    }
    if (existingDoc.frontmatter.attendeesInferred) {
      updates.push(['attendees', attendees.map((n) => `[[${n}]]`)], ['attendees_inferred', attendeesInferred]);
    }
    const wantSuggestion = input.project === UNSORTED_PROJECT && input.suggestedProject ? input.suggestedProject : undefined;
    if (wantSuggestion !== undefined) updates.push(['suggested_project', wantSuggestion]);
    // a fresh summary is current with the transcript's speakers again
    const removeKeys = wantSuggestion === undefined ? ['suggested_project', 'summary_stale'] : ['summary_stale'];
    // generic labels in the transcript this summary was made from: remember it (a placeholder leaves the key alone)
    if (speakersFlag) updates.push(['summary_speakers', speakersFlag]);
    else if (summary !== null) removeKeys.push('summary_speakers');
    if (input.meetingKind) {
      updates.push(['meeting_kind', input.meetingKind.name]);
      if (input.meetingKind.auto) updates.push(['meeting_kind_auto', true]);
      else removeKeys.push('meeting_kind_auto');
    }
    meetingText = patchFrontmatter(replaced.text, updates, removeKeys);
  }
  findBlocks(meetingText, meetingPath); // self-check

  const owners = summary ? summary.actionItems.map((a) => a.owner).filter((o): o is string => o !== null && shouldLinkOwner(o)) : [];
  // a guessed attendee never creates a People note
  const stubCandidates = realNames([...(attendeesInferred ? [] : attendees), ...owners]).filter((n) => !input.people.includes(n));

  // ---------------- phase 2: writes in fixed order
  const written: string[] = [];
  if (transcriptText !== null && transcriptPath !== null) {
    if (await vault.exists(transcriptPath)) throw new InvalidInputError(`${transcriptPath}: transcript note already exists; never overwriting`);
    try {
      await ensureParent(vault, transcriptPath);
      await vault.write(transcriptPath, transcriptText);
    } catch (e) {
      throw new VaultWriteError(transcriptPath, [], e);
    }
    written.push(transcriptPath);
  }

  if (existingText === null) {
    if (await vault.exists(meetingPath)) throw new InvalidInputError(`${meetingPath}: meeting note appeared during processing; never overwriting`);
  }
  try {
    await commitMeetingNote(vault, meetingPath, meetingText, existingText);
  } catch (e) {
    if (e instanceof VaultWriteError) throw new VaultWriteError(e.path, [...written], e.cause);
    throw e;
  }
  written.push(meetingPath);

  let peopleCreated: string[] = [];
  if (stubCandidates.length > 0) {
    try {
      const res = await ensurePeopleStubs(vault, r, stubCandidates, now);
      peopleCreated = res.created;
      for (const n of res.created) written.push(personNotePath(r, n));
      if (res.failed.length > 0) warnings.push(`people stubs not created: ${res.failed.join(', ')}`);
    } catch (e) {
      warnings.push(`people stubs failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    meetingPath,
    meetingNote: name,
    title: existingDoc !== null ? existingDoc.frontmatter.title || meta.title : meta.title,
    transcriptPath,
    transcriptReused,
    summary,
    replacedCanonical: existingDoc !== null && existingDoc.canonical !== null,
    meetingDate: existingDoc !== null && existingDoc.frontmatter.date ? existingDoc.frontmatter.date : meta.date,
    transcriptChange,
    peopleCreated,
    written,
    warnings,
  };
}

// ---------------------------------------------------------------- readers

/**
 * Throws before any model call when a note cannot be reprocessed: missing (NoteNotFoundError), reviewed without
 * `force` (CanonicalLockedError) or with an unparseable canonical block (NoteParseError).
 */
export async function assertReprocessable(vault: VaultAdapter, meetingPath: string, force: boolean): Promise<MeetingDoc> {
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text);
  if (doc.frontmatter.status === 'reviewed' && !force) throw new CanonicalLockedError(meetingPath);
  assertCanonicalParseable(meetingPath, text, doc);
  return doc;
}

export async function readMeetingDoc(vault: VaultAdapter, path: string): Promise<MeetingDoc> {
  return parseMeetingNote(path, await readText(vault, path));
}

/**
 * Candidate paths of every transcript note that belongs to a meeting: the linked one and the `previous_transcripts`
 * versions, each next to the linked note and/or in the folder of its own date. Not checked for existence.
 */
export function transcriptPathsOf(root: string, doc: MeetingDoc, text: string): string[] {
  const r = normalizeRoot(root);
  const names: string[] = [];
  if (doc.frontmatter.transcript !== null) names.push(doc.frontmatter.transcript);
  const prev = parseFrontmatter(text).data['previous_transcripts'];
  if (Array.isArray(prev)) for (const x of prev) names.push(unwikilink(String(x)));
  const out: string[] = [];
  const add = (p: string): void => {
    if (!out.includes(p)) out.push(p);
  };
  for (const n of names) {
    if (n.trim() === '') continue;
    if (doc.transcriptPath !== null) add(joinPath(parentOf(doc.transcriptPath), `${n}.md`));
    const dm = /^(\d{4})-(\d{2})-\d{2}/.exec(n);
    if (dm) add(joinPath(r, 'Transcripts', dm[1], dm[2], `${n}.md`));
  }
  if (doc.transcriptPath !== null) add(doc.transcriptPath);
  return out;
}

export async function readTranscriptForMeeting(vault: VaultAdapter, root: string, doc: MeetingDoc): Promise<Transcript | null> {
  const r = normalizeRoot(root);
  const candidates: string[] = [];
  const linked = doc.frontmatter.transcript;
  if (linked !== null) {
    const dm = /^(\d{4})-(\d{2})-\d{2}/.exec(linked);
    if (dm) candidates.push(joinPath(r, 'Transcripts', dm[1], dm[2], `${linked}.md`));
  }
  try {
    candidates.push(transcriptNotePath(r, doc.name));
  } catch {
    /* name without date prefix: no default candidate */
  }
  for (const p of candidates) {
    const text = await vault.read(p);
    if (text !== null) return parseTranscriptNote(text);
  }
  return null;
}

export async function listMeetings(vault: VaultAdapter, root: string, now: Date, yearsBack = 10): Promise<MeetingRef[]> {
  const r = normalizeRoot(root);
  const refs: MeetingRef[] = [];
  for (let y = now.getFullYear() + 1; y >= now.getFullYear() - yearsBack; y--) {
    const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
    const lists = await Promise.all(months.map((mm) => vault.list(joinPath(r, 'Meetings', String(y), mm))));
    for (const files of lists) {
      for (const f of files) {
        if (!f.endsWith('.md')) continue;
        const name = noteNameFromPath(f);
        const m = /^(\d{4}-\d{2}-\d{2}) /.exec(name);
        if (m) refs.push({ name, path: f, date: m[1] });
      }
    }
  }
  return refs.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

// ---------------------------------------------------------------- title

function collapseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** Replaces the first `# ` line of the body when its text equals one of `olds`; returns null when not applicable. */
function replaceFirstH1(text: string, olds: string[], next: string): string | null {
  const fm = parseFrontmatter(text);
  const bodyStart = fm.present ? text.length - fm.body.length : 0;
  const re = /^# (.*)$/m;
  const m = re.exec(text.slice(bodyStart));
  if (!m) return null;
  if (!olds.includes(collapseWs(m[1]))) return null;
  const at = bodyStart + m.index;
  return text.slice(0, at) + `# ${next}` + text.slice(at + m[0].length);
}

/**
 * Changes the shown title: frontmatter title, the H1 right after the frontmatter, the transcript note title.
 * The file name stays (it is the wikilink target of project notes and the processed index).
 */
export async function setMeetingTitle(
  vault: VaultAdapter,
  meetingPath: string,
  title: string,
  /** `keepAuto`: the title is only corrected (not typed by the user), so `title_auto` stays as it is. */
  opts: { keepAuto?: boolean } = {},
): Promise<{ written: string[]; title: string; warnings: string[] }> {
  const clean = sanitizeFileName(collapseWs(title), 80, '');
  if (clean === '') throw new InvalidInputError('제목이 비어 있습니다.');
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text); // validates type and markers
  const oldTitle = doc.frontmatter.title;
  const warnings: string[] = [];
  const written: string[] = [];
  let next = patchFrontmatter(text, [['title', clean]], opts.keepAuto ? [] : ['title_auto']);
  const h1 = replaceFirstH1(next, [collapseWs(oldTitle), doc.name], clean);
  if (h1 !== null) next = h1;
  if (next !== text) {
    // Not commitMeetingNote: its I4 guard refuses any change outside the managed blocks, and the H1 is one on purpose.
    // Everything else outside the frontmatter and the H1 is untouched by construction; the blocks are re-validated.
    findBlocks(next, meetingPath);
    try {
      await vault.write(meetingPath, next);
    } catch (e) {
      throw new VaultWriteError(meetingPath, [], e);
    }
    written.push(meetingPath);
  }
  if (doc.transcriptPath !== null && clean !== oldTitle) {
    try {
      const t = await vault.read(doc.transcriptPath);
      if (t !== null) {
        const nt = replaceFirstH1(t, [`${collapseWs(oldTitle)} (전사)`, `${doc.name} (전사)`], `${clean} (전사)`);
        if (nt !== null && nt !== t) {
          await vault.write(doc.transcriptPath, nt);
          written.push(doc.transcriptPath);
        }
      }
    } catch (e) {
      warnings.push(`전사 노트의 제목은 바꾸지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { written, title: clean, warnings };
}

// ---------------------------------------------------------------- meeting kind

/**
 * Sets the `meeting_kind` frontmatter. Only the frontmatter changes, in one write (none when nothing changes).
 * Manual by default: the auto flag is removed; `opts.auto` sets `meeting_kind_auto: true`.
 */
export async function setMeetingKind(
  vault: VaultAdapter,
  meetingPath: string,
  kind: string,
  opts: { auto?: boolean } = {},
): Promise<{ written: string[] }> {
  const name = collapseWs(kind);
  if (name === '') throw new InvalidInputError('유형이 비어 있습니다.');
  const text = await readText(vault, meetingPath);
  parseMeetingNote(meetingPath, text); // validates type and markers
  const next = opts.auto
    ? patchFrontmatter(text, [['meeting_kind', name], ['meeting_kind_auto', true]])
    : patchFrontmatter(text, [['meeting_kind', name]], ['meeting_kind_auto']);
  if (next === text) return { written: [] };
  findBlocks(next, meetingPath); // self-check
  try {
    await vault.write(meetingPath, next);
  } catch (e) {
    throw new VaultWriteError(meetingPath, [], e);
  }
  return { written: [meetingPath] };
}

/**
 * Sets (`'speakers'`) or clears (`null`) the `summary_stale` frontmatter flag. Only the frontmatter changes, in one
 * write (none when nothing changes).
 */
export async function setSummaryStale(
  vault: VaultAdapter,
  meetingPath: string,
  stale: 'speakers' | null,
): Promise<{ written: string[] }> {
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text); // validates type and markers
  // a missing or placeholder summary cannot be out of date
  if (stale !== null && (doc.canonical === null || doc.canonical.origin.kind === 'placeholder')) return { written: [] };
  const next = stale === null ? patchFrontmatter(text, [], ['summary_stale']) : patchFrontmatter(text, [['summary_stale', stale]]);
  if (next === text) return { written: [] };
  findBlocks(next, meetingPath); // self-check
  try {
    await vault.write(meetingPath, next);
  } catch (e) {
    throw new VaultWriteError(meetingPath, [], e);
  }
  return { written: [meetingPath] };
}

// ---------------------------------------------------------------- project assignment

/**
 * Sets the `project` frontmatter of a meeting note (Unsorted or a project name). Only the frontmatter changes, in ONE
 * write. `opts.movingFrom`: a project name sets the `moving_from` marker (an interrupted move can be resumed from it),
 * null removes it, undefined leaves it. `opts.clearAuto` removes `project_auto` (the user decided the project).
 */
export async function setMeetingProject(
  vault: VaultAdapter,
  meetingPath: string,
  project: string,
  opts: { movingFrom?: string | null; clearAuto?: boolean } = {},
): Promise<{ written: string[] }> {
  const text = await readText(vault, meetingPath);
  parseMeetingNote(meetingPath, text); // validates type and markers
  const value = project === UNSORTED_PROJECT ? UNSORTED_PROJECT : `[[${project}]]`;
  const sets: [string, string][] = [['project', value]];
  const removes: string[] = [];
  if (project !== UNSORTED_PROJECT || opts.clearAuto) removes.push('suggested_project');
  if (opts.clearAuto) removes.push('project_auto');
  if (typeof opts.movingFrom === 'string') sets.push(['moving_from', `[[${opts.movingFrom}]]`]);
  else if (opts.movingFrom === null) removes.push('moving_from');
  const next = patchFrontmatter(text, sets, removes);
  if (next === text) return { written: [] };
  await commitMeetingNote(vault, meetingPath, next, text);
  return { written: [meetingPath] };
}

/**
 * Follows a whole-meeting speaker rename in the `attendees` frontmatter: an entry equal to an old label becomes the
 * new name (a `[[wikilink]]` stays a wikilink; a plain unnamed label such as `화자 1` becomes a wikilink like any real
 * name, other plain entries stay plain). Order is kept, a name already present is not duplicated, entries that are
 * not renamed and `attendees_inferred` are untouched. Labels not in the list are not added. Names must be normalised.
 * The person side of each `role_map` pair (`ROLE=name`, stored by the minutes import) follows in the same write when it
 * equals an old label exactly; role keys stay.
 */
export async function renameMeetingAttendees(
  vault: VaultAdapter,
  meetingPath: string,
  map: Record<string, string>,
): Promise<{ written: string[] }> {
  const text = await readText(vault, meetingPath);
  parseMeetingNote(meetingPath, text); // validates type and markers
  const data = parseFrontmatter(text).data;
  const raw = data['attendees'];
  const entries = Array.isArray(raw) ? raw.map((x) => String(x)) : typeof raw === 'string' && raw !== '' ? [raw] : [];
  const out: string[] = [];
  const seen = new Set<string>();
  let changed = false;
  for (const entry of entries) {
    const name = unwikilink(entry);
    const to = Object.prototype.hasOwnProperty.call(map, name) ? map[name] : undefined;
    const value = to === undefined ? entry : /^\s*['"]?\[\[/.test(entry) || SPEAKER_LABEL_RE.test(name) ? `[[${to}]]` : to;
    const key = unwikilink(value);
    if (seen.has(key)) {
      changed = true;
      continue;
    }
    seen.add(key);
    if (to !== undefined) changed = true;
    out.push(value);
  }
  let roleChanged = false;
  const rawRoles = data['role_map'];
  const roles = (Array.isArray(rawRoles) ? rawRoles.map((x) => String(x)) : []).map((pair) => {
    const m = /^([^=]+=\s*)(.*?)(\s*)$/.exec(pair);
    if (!m || !Object.prototype.hasOwnProperty.call(map, m[2])) return pair;
    roleChanged = true;
    return `${m[1]}${map[m[2]]}${m[3]}`;
  });
  if (!changed && !roleChanged) return { written: [] };
  const next = patchFrontmatter(text, [
    ['attendees', changed ? out : undefined],
    ['role_map', roleChanged ? roles : undefined],
  ]);
  if (next === text) return { written: [] };
  await commitMeetingNote(vault, meetingPath, next, text);
  return { written: [meetingPath] };
}

/**
 * Replaces `attendees` with the given normalised names and sets `attendees_inferred: false` (no longer an AI guess).
 * Real names become wikilinks, generic labels stay plain. One write; none when nothing changes.
 */
export async function setMeetingAttendees(
  vault: VaultAdapter,
  meetingPath: string,
  names: string[],
): Promise<{ written: string[] }> {
  const text = await readText(vault, meetingPath);
  parseMeetingNote(meetingPath, text); // validates type and markers
  const wanted: string[] = [];
  for (const n of names) if (!wanted.includes(n)) wanted.push(n);
  const entries = wanted.map((n) => (SPEAKER_LABEL_RE.test(n.trim()) ? n : `[[${n}]]`));
  const fm = parseFrontmatter(text).data;
  const raw = fm['attendees'];
  const current = Array.isArray(raw) ? raw.map((x) => String(x)) : typeof raw === 'string' && raw !== '' ? [raw] : [];
  const same = current.length === wanted.length && current.every((c, i) => unwikilink(c) === wanted[i]);
  if (same && fm['attendees_inferred'] !== true) return { written: [] };
  const next = patchFrontmatter(text, [
    ['attendees', entries],
    ['attendees_inferred', false],
  ]);
  if (next === text) return { written: [] };
  await commitMeetingNote(vault, meetingPath, next, text);
  return { written: [meetingPath] };
}

/**
 * Adds "wrong → right" pairs to the frontmatter `term_fixes` (audit trail; reapplied when the meeting is processed
 * again). A newer pair for the same wrong form replaces the older one. Only the frontmatter changes, in ONE write.
 */
export async function recordTermFixes(
  vault: VaultAdapter,
  meetingPath: string,
  rules: TermRule[],
): Promise<{ written: string[] }> {
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text); // validates type and markers
  const wrongKey = (s: string): string => normalizeForCompare(parseTermFix(s)?.wrong ?? s);
  let list = [...doc.frontmatter.termFixes];
  for (const r of rules) {
    const k = normalizeForCompare(r.wrong);
    list = list.filter((x) => wrongKey(x) !== k);
    list.push(formatTermFix(r));
  }
  if (list.length === doc.frontmatter.termFixes.length && list.every((x, i) => x === doc.frontmatter.termFixes[i])) {
    return { written: [] };
  }
  const next = patchFrontmatter(text, [['term_fixes', list]]);
  if (next === text) return { written: [] };
  await commitMeetingNote(vault, meetingPath, next, text);
  return { written: [meetingPath] };
}

// ---------------------------------------------------------------- appendAnalysis / promote

export async function appendAnalysis(
  vault: VaultAdapter,
  meetingPath: string,
  entry: Omit<AnalysisEntry, 'id'>,
): Promise<AttachResult> {
  const text = await readText(vault, meetingPath);
  parseMeetingNote(meetingPath, text); // validates type and markers
  const body = normalizeText(entry.text);
  if (body === '') throw new InvalidInputError('analysis text is empty');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(entry.date)) throw new InvalidInputError(`invalid analysis date: ${entry.date}`);
  const question = entry.question !== null && entry.question.trim() !== '' ? entry.question.trim() : null;

  const existing = blockContentOf(text, BLOCK.analyses) ?? '';
  const prefix = `an-${compactDate(entry.date.slice(0, 10))}`;
  const full: AnalysisEntry = { ...entry, question, text: body, id: `${prefix}-${nextEntryNumber(existing, prefix)}` };
  const next = replaceBlock(text, BLOCK.analyses, appendEntryText(existing, renderAnalysisEntry(full)), ANALYSES_PLACEMENT, meetingPath);
  await commitMeetingNote(vault, meetingPath, next, text);
  return { entry: full, written: [meetingPath] };
}

export async function promoteAnalysisToCanonical(
  vault: VaultAdapter,
  meetingPath: string,
  analysisId: string,
  now: Date,
): Promise<PromoteResult> {
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text);
  const analysis = doc.analyses.find((a) => a.id === analysisId);
  if (!analysis) throw new InvalidInputError(`analysis not found in ${meetingPath}: ${analysisId}`);
  assertCanonicalParseable(meetingPath, text, doc);

  const record: CanonicalRecord = {
    origin: { kind: 'promoted', analysisId, from: analysis.origin, model: analysis.model, at: localDateTime(now) },
    format: 'markdown',
    markdown: analysis.text,
    summary: null,
  };
  const replaced = replaceCanonicalInText(text, doc.canonical, record, 'promote', now);
  const model =
    analysis.model ?? (analysis.origin.kind === 'pasted' ? `external:${analysis.origin.source}` : analysis.origin.model);
  const next = patchFrontmatter(replaced.text, [['summary_model', model]]);
  await commitMeetingNote(vault, meetingPath, next, text);
  return { meetingPath, historyId: replaced.historyId, written: [meetingPath] };
}

// ---------------------------------------------------------------- targeted canonical correction

export interface CorrectionOutcome {
  markdown: string;
  /** Occurrences replaced per input correction (same order); 0 = fragment not found. */
  counts: number[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whitespace-tolerant matcher for a fragment copied from the summary (a whitespace run matches any whitespace run). */
function fragmentRegex(find: string): RegExp | null {
  const parts = find.trim().split(/\s+/).filter((p) => p !== '');
  if (parts.length === 0) return null;
  return new RegExp(parts.map(escapeRegExp).join('\\s+'), 'g');
}

const BLOCK_ID_MARK = /\^[\w-]+/;

/**
 * Pure: replaces every occurrence of each `find` with `replace` in the canonical markdown, in order.
 * Block ids ("^a-...") are never altered: a correction that mentions one is counted as not found.
 */
export function applyCorrectionsToMarkdown(
  markdown: string,
  corrections: { find: string; replace: string }[],
): CorrectionOutcome {
  let out = markdown;
  const counts: number[] = [];
  for (const c of corrections) {
    const re = fragmentRegex(c.find);
    let n = 0;
    if (re && !BLOCK_ID_MARK.test(c.find) && !BLOCK_ID_MARK.test(c.replace)) {
      out = out.replace(re, () => {
        n++;
        return c.replace;
      });
    }
    counts.push(n);
  }
  return { markdown: out, counts };
}

/**
 * Writes a corrected canonical summary (targeted find/replace on the current one). The previous canonical goes to
 * the history block (reason 'correct'); everything outside the canonical and history blocks is untouched.
 * Throws InvalidInputError when the canonical is absent/placeholder, a fragment is not found, or nothing changes.
 */
export async function correctCanonicalSummary(
  vault: VaultAdapter,
  meetingPath: string,
  corrections: { find: string; replace: string }[],
  now: Date,
): Promise<{ meetingPath: string; historyId: string | null; replacedCount: number; written: string[] }> {
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text);
  assertCanonicalParseable(meetingPath, text, doc);
  const canon = doc.canonical;
  if (!isSubstantive(canon)) throw new InvalidInputError(`정리본이 없거나 자리표시자라 수정할 수 없음: ${meetingPath}`);
  if (corrections.length === 0) throw new InvalidInputError('수정할 내용이 없음');
  const r = applyCorrectionsToMarkdown(canon.markdown, corrections);
  const missing = corrections.filter((_, i) => r.counts[i] === 0).map((c) => `"${c.find}"`);
  if (missing.length > 0) throw new InvalidInputError(`정리본에서 찾지 못한 문구: ${missing.join(', ')}`);
  if (r.markdown === canon.markdown) throw new InvalidInputError('수정 결과가 현재 정리본과 같음');
  const summary = canon.format === 'structured' ? parseCanonicalBody(r.markdown) : null;
  if (canon.format === 'structured' && summary === null) {
    throw new InvalidInputError('요약 형식이 깨질 수 있어 이 문구는 바꿀 수 없습니다.');
  }
  const record: CanonicalRecord = {
    origin: canon.origin,
    format: canon.format,
    markdown: r.markdown,
    summary,
  };
  const replaced = replaceCanonicalInText(text, canon, record, 'correct', now);
  await commitMeetingNote(vault, meetingPath, replaced.text, text);
  return { meetingPath, historyId: replaced.historyId, replacedCount: r.counts.reduce((a, b) => a + b, 0), written: [meetingPath] };
}

/**
 * Replaces the canonical with a new structured summary (history reason 'correct'; the previous canonical stays in the
 * history block). Throws InvalidInputError when the canonical is absent/placeholder or nothing changes.
 */
export async function rewriteCanonicalSummary(
  vault: VaultAdapter,
  meetingPath: string,
  next: MeetingSummary,
  now: Date,
): Promise<{ written: string[]; historyId: string | null }> {
  const text = await readText(vault, meetingPath);
  const doc = parseMeetingNote(meetingPath, text);
  assertCanonicalParseable(meetingPath, text, doc);
  const canon = doc.canonical;
  if (!isSubstantive(canon)) throw new InvalidInputError(`정리본이 없거나 자리표시자라 수정할 수 없음: ${meetingPath}`);
  const normalized = normalizeSummary(next);
  const markdown = renderCanonicalBody(normalized);
  if (markdown === canon.markdown) throw new InvalidInputError('바뀐 내용이 없습니다.');
  const record: CanonicalRecord = { origin: canon.origin, format: 'structured', markdown, summary: normalized };
  const replaced = replaceCanonicalInText(text, canon, record, 'correct', now);
  await commitMeetingNote(vault, meetingPath, replaced.text, text);
  return { written: [meetingPath], historyId: replaced.historyId };
}
