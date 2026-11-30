import type { Transcript } from '../types';
import { readProjectContext } from '../context';
import {
  contextPackPath,
  firstTextLine,
  listPeople,
  normalizeRoot,
  parseMeetingNote,
  stripObsidian,
  type ActionItem,
  type AnalysisEntry,
  type CanonicalRecord,
  type DecisionLogEntry,
  type MeetingDoc,
  type MeetingSummary,
  type ProjectContext,
} from '../vault';
import { notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';
import { listSpeakers, type SpeakerInfo } from './speakers';

/** Read-only helpers for the R2P app view (never writes a note). Imported by path, not through the barrel. */
export type CanonicalState = 'structured' | 'markdown' | 'placeholder' | 'none';

export interface NoteDigest {
  /** First line of the summary (structured) or first text line (markdown); null otherwise. */
  summaryLine: string | null;
  canonical: CanonicalState;
  /** Structured: action items not done; else 0. */
  openActions: number;
  /** parseMeetingNote threw. */
  unreadable: boolean;
}

export function canonicalStateOf(rec: CanonicalRecord | null): CanonicalState {
  if (!rec) return 'none';
  if (rec.origin.kind === 'placeholder') return 'placeholder';
  return rec.summary !== null ? 'structured' : 'markdown';
}

function cut(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

function markdownLine(markdown: string): string {
  const stripped = stripObsidian(markdown)
    .split(/\r?\n/)
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  return firstTextLine(stripped);
}

export function summaryLineOf(rec: CanonicalRecord | null, max = 120): string | null {
  const state = canonicalStateOf(rec);
  if (!rec || state === 'none' || state === 'placeholder') return null;
  if (state === 'structured') {
    const first = rec.summary?.summary[0]?.trim();
    if (first) return cut(first, max);
  }
  const line = markdownLine(rec.markdown);
  return line === '' ? null : cut(line, max);
}

export function digestMeetingNote(path: string, text: string): NoteDigest {
  try {
    const doc = parseMeetingNote(path, text);
    const rec = doc.canonical;
    const open = rec?.summary ? rec.summary.actionItems.filter((a) => !a.done).length : 0;
    return { summaryLine: summaryLineOf(rec), canonical: canonicalStateOf(rec), openActions: open, unreadable: false };
  } catch {
    return { summaryLine: null, canonical: 'none', openActions: 0, unreadable: true };
  }
}

// ---------------------------------------------------------------- M2: meeting detail

export interface MeetingActionView {
  item: ActionItem;
  /** item.done || the project note lists it as done. */
  done: boolean;
  /** An action with the same id exists in the project note. */
  inProject: boolean;
  doneDate: string | null;
  resolvedIn: string | null;
}

export interface MeetingDetail {
  doc: MeetingDoc;
  transcript: Transcript | null;
  /** null for Unsorted or a missing project note. */
  project: ProjectContext | null;
  canonicalState: CanonicalState;
  summary: MeetingSummary | null;
  actions: MeetingActionView[];
  /** origin.kind === 'pasted', newest first. */
  saved: AnalysisEntry[];
  /** origin.kind === 'asked', oldest first (chat order). */
  qa: AnalysisEntry[];
  speakers: SpeakerInfo[];
  /** People notes; [] on error. */
  people: string[];
}

export function mergeActionState(items: ActionItem[], project: ProjectContext | null): MeetingActionView[] {
  const byId = new Map<string, ActionItem>();
  for (const a of project?.actions ?? []) byId.set(a.id, a);
  return items.map((item) => {
    const p = byId.get(item.id);
    return {
      item,
      done: item.done || p?.done === true,
      inProject: p !== undefined,
      doneDate: item.doneDate ?? p?.doneDate ?? null,
      resolvedIn: p?.resolvedIn ?? null,
    };
  });
}

export function splitAnalyses(list: AnalysisEntry[]): { saved: AnalysisEntry[]; qa: AnalysisEntry[] } {
  const saved = list.filter((a) => a.origin.kind === 'pasted').sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const qa = list.filter((a) => a.origin.kind === 'asked').sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { saved, qa };
}

/** `loadMeeting` plus everything the detail screen shows. Throws what `loadMeeting` throws. */
export async function loadMeetingDetail(deps: Pick<AppDeps, 'vault' | 'settings'>, meetingPath: string): Promise<MeetingDetail> {
  const { doc, transcript, project } = await loadMeeting(deps, meetingPath);
  const summary = doc.canonical?.summary ?? null;
  let people: string[] = [];
  try {
    people = await listPeople(deps.vault, normalizeRoot(notesConfig(deps.settings).rootFolder));
  } catch {
    people = [];
  }
  return {
    doc,
    transcript,
    project,
    canonicalState: canonicalStateOf(doc.canonical),
    summary,
    actions: summary ? mergeActionState(summary.actionItems, project) : [],
    ...splitAnalyses(doc.analyses),
    speakers: transcript ? listSpeakers(transcript, 4) : [],
    people,
  };
}

// ---------------------------------------------------------------- M4: project overview

export interface ProjectOverview {
  context: ProjectContext;
  /** Open actions in block order. */
  open: ActionItem[];
  /** Done actions, newest done date first. */
  done: ActionItem[];
  /** Newest first (the context keeps them oldest first). */
  decisions: DecisionLogEntry[];
  packPath: string;
  packExists: boolean;
}

/** One project note read (+ an existence check of the pack). null when the project note is missing. */
export async function loadProjectOverview(deps: Pick<AppDeps, 'vault' | 'settings'>, project: string): Promise<ProjectOverview | null> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const context = await readProjectContext(deps.vault, root, project);
  if (!context) return null;
  const packPath = contextPackPath(root, project);
  let packExists = false;
  try {
    packExists = await deps.vault.exists(packPath);
  } catch {
    packExists = false;
  }
  return {
    context,
    open: context.actions.filter((a) => !a.done),
    done: context.actions.filter((a) => a.done).sort((a, b) => (b.doneDate ?? '').localeCompare(a.doneDate ?? '')),
    decisions: [...context.decisions].reverse(),
    packPath,
    packExists,
  };
}
