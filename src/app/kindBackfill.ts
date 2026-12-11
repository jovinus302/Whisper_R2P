/**
 * "기존 회의 유형 채우기": gives a kind to meetings that have none yet. Step 1 (preview) is rules only, no model.
 * Step 2 (explicit, separate) asks the light model per undecided meeting with the STORED summary lines (never the
 * transcript). Apply re-reads every note and never overwrites a kind that appeared in the meantime.
 */
import { kindEvidenceFromNames, ruleKind } from '../kinds/rules';
import { kindByName } from '../kinds/model';
import { readKinds, readUserNames } from '../kinds/store';
import { classifyMeetingKind } from '../llm/meetingKind';
import {
  SPEAKER_LABEL_RE,
  listMeetings,
  normalizeRoot,
  readMeetingDoc,
  readTranscriptForMeeting,
  type MeetingDoc,
} from '../vault';
import { serialMeetingOp } from './assignProject';
import { setMeetingKindWithReview } from './meetingKind';
import { notesConfig, type AppDeps } from './deps';
import { recordingVault, type UndoRecord } from './undo';

export interface KindBackfillItem {
  path: string;
  title: string;
  date: string;
  proposal: string | null;
  /** An automatic kind the note already has (the proposal changes it); null = the note has none. */
  currentKind?: string | null;
  method: 'rule' | 'fallback-rule' | 'llm' | 'none';
  confidence: 'high' | 'medium' | 'low' | null;
  reason: string;
  /** The stored canonical summary lines (structured summaries only); what the model step sends. */
  summaryLines: string[];
  titleAuto: boolean;
  attendees: string[];
  speakers: string[];
}

export interface KindBackfillSignal {
  cancelled: boolean;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function structured(doc: MeetingDoc): NonNullable<MeetingDoc['canonical']>['summary'] {
  return doc.canonical && doc.canonical.origin.kind !== 'placeholder' ? doc.canonical.summary : null;
}

function canonicalNames(doc: MeetingDoc): string[] {
  const s = structured(doc);
  if (!s) return [];
  const out: string[] = [];
  for (const t of s.topics) for (const p of t.points) if (p.speaker) out.push(p.speaker);
  for (const d of s.decisions) if (d.decidedBy) out.push(d.decidedBy);
  for (const a of s.actionItems) if (a.owner) out.push(a.owner);
  return out;
}

function summaryLinesOf(doc: MeetingDoc): string[] {
  const s = structured(doc);
  return s ? s.summary.map((l) => l.trim()).filter((l) => l !== '').slice(0, 10) : [];
}

/**
 * Meetings without a `meeting_kind`, newest first, each with the rule result (rules only, no model). Meetings with an
 * AUTOMATIC kind are listed too when a title keyword now decides a different kind; a manual kind is never listed.
 */
export async function previewKindBackfill(
  deps: AppDeps,
  signal: KindBackfillSignal,
  onProgress?: (i: number, n: number) => void,
): Promise<KindBackfillItem[]> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const kinds = await readKinds(deps.vault, root);
  if (kinds.kinds.length === 0) return [];
  const userNames = await readUserNames(deps.vault, root, kinds);
  const me = [...userNames, ...kinds.me];
  const refs = await listMeetings(deps.vault, root, deps.now());
  const out: KindBackfillItem[] = [];
  for (let i = 0; i < refs.length; i++) {
    if (i % 5 === 0) {
      await tick();
      if (signal.cancelled) return out;
    }
    onProgress?.(i + 1, refs.length);
    const ref = refs[i];
    try {
      const doc = await readMeetingDoc(deps.vault, ref.path);
      const fm = doc.frontmatter;
      const hasAuto = fm.meetingKind !== null && fm.meetingKindAuto;
      if (fm.meetingKind !== null && !hasAuto) continue;
      let speakers = canonicalNames(doc);
      const attendees = (fm.attendeesInferred ? [] : fm.attendees).map((a) => a.trim()).filter((a) => a !== '');
      if (attendees.length === 0) {
        // the transcript note's speakers: one extra read, no model
        const t = await readTranscriptForMeeting(deps.vault, root, doc).catch(() => null);
        if (t) {
          speakers = t.utterances.map((u) => (u.speaker ?? '').trim()).filter((s) => s !== '');
          if (t.utterances.some((u) => (u.speaker ?? '').trim() === '')) speakers.push('화자 0');
        }
      }
      const rule = ruleKind(kinds.kinds, kindEvidenceFromNames(speakers, attendees), me, fm.title);
      if (hasAuto && !(rule.kind !== null && rule.reason.startsWith('제목에') && rule.kind !== fm.meetingKind)) continue;
      out.push({
        path: ref.path,
        title: fm.title,
        date: ref.date as string,
        proposal: rule.kind,
        ...(hasAuto ? { currentKind: fm.meetingKind } : {}),
        method: rule.kind === null ? 'none' : rule.method === 'fallback-rule' ? 'fallback-rule' : 'rule',
        confidence: rule.confidence,
        reason: rule.reason,
        summaryLines: summaryLinesOf(doc),
        titleAuto: fm.titleAuto,
        attendees,
        speakers: [...new Set(speakers.filter((s) => !SPEAKER_LABEL_RE.test(s.trim())))],
      });
    } catch {
      out.push({
        path: ref.path,
        title: ref.name,
        date: ref.date as string,
        proposal: null,
        method: 'none',
        confidence: null,
        reason: '회의 노트를 읽지 못했습니다',
        summaryLines: [],
        titleAuto: false,
        attendees: [],
        speakers: [],
      });
    }
  }
  return out;
}

/** Asks the light model for the items the rules could not decide (method 'none'), 2 at a time. Cancellable. */
export async function guessKindsWithLlm(
  deps: AppDeps,
  items: KindBackfillItem[],
  signal: KindBackfillSignal,
  onProgress?: (i: number, n: number) => void,
): Promise<KindBackfillItem[]> {
  const cfg = notesConfig(deps.settings);
  const root = normalizeRoot(cfg.rootFolder);
  const kinds = await readKinds(deps.vault, root);
  const userNames = await readUserNames(deps.vault, root, kinds);
  const result = items.map((x) => ({ ...x }));
  const todo = result.filter((x) => x.method === 'none' && x.proposal === null && x.summaryLines.length > 0);
  for (const x of result) {
    if (x.method === 'none' && x.summaryLines.length === 0 && x.reason !== '회의 노트를 읽지 못했습니다') x.reason = '구조화된 요약이 없어 건너뜀';
  }
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal.cancelled) return;
      const at = next++;
      if (at >= todo.length) return;
      const x = todo[at];
      const r = await classifyMeetingKind(deps.llm, {
        kinds: kinds.kinds,
        title: x.title,
        titleAuto: x.titleAuto,
        date: x.date,
        attendees: x.attendees,
        speakers: x.speakers,
        userName: userNames[0] ?? null,
        summaryLines: x.summaryLines,
        model: cfg.models.light,
      });
      if (signal.cancelled) return;
      if (r.kind !== null) {
        x.proposal = r.kind;
        x.method = 'llm';
      }
      x.confidence = r.confidence;
      x.reason = r.reason;
      done += 1;
      onProgress?.(done, todo.length);
    }
  };
  await Promise.all([worker(), worker()]);
  return result;
}

/** Writes the proposals as automatic kinds, one undo record. A note that gained a kind meanwhile is skipped. */
export function applyKindBackfill(
  deps: AppDeps,
  items: KindBackfillItem[],
  onProgress?: (i: number, n: number) => void,
): Promise<{ written: string[]; skipped: number; undo: UndoRecord | null }> {
  return serialMeetingOp(async () => {
    const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
    const kinds = await readKinds(deps.vault, root);
    const rec = recordingVault(deps.vault);
    const todo = items.filter((x) => x.proposal !== null);
    const written: string[] = [];
    let skipped = 0;
    for (let i = 0; i < todo.length; i++) {
      onProgress?.(i + 1, todo.length);
      const x = todo[i];
      try {
        const kind = kindByName(kinds.kinds, x.proposal as string);
        if (!kind) {
          skipped += 1;
          continue;
        }
        const doc = await readMeetingDoc(rec.vault, x.path);
        const cur = doc.frontmatter.meetingKind;
        // a kind that appeared meanwhile is kept; an automatic kind is replaced only if it is still the one previewed
        if (cur !== null && !(x.currentKind != null && doc.frontmatter.meetingKindAuto && cur === x.currentKind)) {
          skipped += 1;
          continue;
        }
        const r = await setMeetingKindWithReview(rec.vault, deps.settings, x.path, kind.name, { auto: true });
        written.push(...r.written);
      } catch {
        skipped += 1;
      }
    }
    return { written, skipped, undo: written.length > 0 ? rec.take('회의 유형 채우기', deps.now().getTime()) : null };
  });
}
