/**
 * Builders of the hidden-log drafts for MANUAL block edits (split / merge / reassign). Locating fields only (meeting
 * path, block start, piece indices, character counts, speaker KINDS): no text and no names.
 */
import { contextSpeakers, findQaCuts } from '../transcript/qaSplit';
import { splitPieces } from '../transcript/splitBlock';
import type { Transcript } from '../types';
import { SPEAKER_LABEL_RE } from '../vault';
import { labelKind, partKind, type QaLogDraft, type QaLogEvent, type QaSplitLog } from './qaSplitLog';

const generic = (s: string): boolean => SPEAKER_LABEL_RE.test(s.trim());
const chars = (s: string): number => Array.from(s).length;

export function manualSplitDraft(o: {
  meeting: string;
  transcript: Transcript;
  index: number;
  /** Cuts the user confirmed and the ones the dialog opened with. */
  cuts: readonly number[];
  preselected: readonly number[];
  /** Parts as written: speaker + lines. */
  parts: readonly { speaker: string; lines: readonly string[] }[];
  detectionRun: boolean;
}): QaLogDraft {
  const utts = o.transcript.utterances;
  const u = utts[o.index];
  const label = u.speaker ?? '';
  const ctx = contextSpeakers(utts, o.index);
  const existing = [...new Set(utts.map((x) => x.speaker).filter((x): x is string => !!x))];
  const regex = findQaCuts(u.text);
  const cuts = [...o.cuts];
  return {
    type: 'manual-split',
    meeting: o.meeting,
    blockStart: u.startSec,
    pieces: splitPieces(u.text).length,
    blockChars: chars(u.text),
    cuts,
    cutRules: cuts.map((c) => regex.find((r) => r.at === c)?.rules.join('+') ?? 'none'),
    preselected: [...o.preselected],
    partChars: o.parts.map((p) => chars(p.lines.join(' '))),
    partKinds: o.parts.map((p, j) => (j === 0 ? 'kept-original' : partKind(p.speaker, { label, prev: ctx.prev, next: ctx.next, existing, generic }))),
    detectionRun: o.detectionRun,
  };
}

export async function manualMergeDraft(log: QaSplitLog, o: { meeting: string; transcript: Transcript; index: number }): Promise<QaLogDraft> {
  const utts = o.transcript.utterances;
  const u = utts[o.index];
  const prev = utts[o.index - 1];
  const [origin, prevOrigin] = await log.origins(o.meeting, [u.startSec, prev?.startSec ?? -1]);
  return {
    type: 'manual-merge',
    meeting: o.meeting,
    blockStart: u.startSec,
    blockChars: chars(u.text),
    ...(prev ? { prevStart: prev.startSec, prevChars: chars(prev.text) } : {}),
    origin,
    prevOrigin,
  };
}

export function manualReassignDraft(o: { meeting: string; transcript: Transcript; scope: string; changed: readonly number[]; from: string; to: string }): QaLogDraft {
  const utts = o.transcript.utterances;
  const existing = [...new Set(utts.map((x) => x.speaker).filter((x): x is string => !!x))];
  const first = utts[o.changed[0]];
  const last = utts[o.changed[o.changed.length - 1]];
  return {
    type: 'manual-reassign',
    meeting: o.meeting,
    scope: o.scope,
    count: o.changed.length,
    fromKind: labelKind(o.from, existing, generic),
    toKind: labelKind(o.to, existing, generic),
    ...(first ? { blockStart: first.startSec } : {}),
    ...(last ? { lastStart: last.startSec } : {}),
  };
}

/** Whole-speaker renames (the "모든 화자 이름 지정" modal): one reassign draft per renamed speaker, kinds only. */
export function manualRenameDrafts(o: { meeting: string; transcript: Transcript; renamed: Readonly<Record<string, string>> }): QaLogDraft[] {
  return Object.entries(o.renamed).flatMap(([from, to]) => {
    const changed = o.transcript.utterances.flatMap((x, i) => (x.speaker === from ? [i] : []));
    return changed.length === 0 ? [] : [manualReassignDraft({ meeting: o.meeting, transcript: o.transcript, scope: 'rename', changed, from, to })];
  });
}

/** Logs a manual split and links the events to its undo handle. Never throws. */
export async function logManualSplit(log: QaSplitLog, undoHandle: object, o: Omit<Parameters<typeof manualSplitDraft>[0], 'detectionRun'>): Promise<void> {
  try {
    const detectionRun = await log.ranFor(o.meeting);
    const evs: QaLogEvent[] = log.append([manualSplitDraft({ ...o, detectionRun })]);
    log.link(undoHandle, evs);
  } catch {
    /* the log never gets in the way */
  }
}
