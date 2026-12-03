/**
 * What the model sees (and nothing else): the canonical summary as numbered items, the meeting meta, speakers with one
 * short sample each, the glossary, and the project / people names. The transcript body is never part of it.
 */
import { loadMeeting, notesConfig, listSpeakers, type AppDeps } from '../app';
import { listProjects } from '../context';
import { readGlossary } from '../glossary/store';
import {
  BLOCK,
  InvalidInputError,
  UNSORTED_PROJECT,
  findBlock,
  normalizeRoot,
  listPeople,
} from '../vault';

export const LIMITS = {
  instruction: 1000,
  summaryLine: 300,
  item: 300,
  maxSummaryLines: 12,
  maxActions: 20,
  markdownCanonical: 6000,
  topics: 20,
  speakers: 12,
  speakerSample: 80,
  glossaryEntries: 150,
  glossaryChars: 4000,
  projects: 100,
  people: 150,
  historyTurns: 2,
  historyReply: 600,
  title: 120,
} as const;

export interface SnapshotItem {
  ref: string;
  text: string;
}
export interface SnapshotAction {
  ref: string;
  id: string;
  task: string;
  owner: string | null;
  due: string | null;
  done: boolean;
}
export interface MeetingSnapshot {
  path: string;
  name: string;
  title: string;
  date: string;
  project: string | null;
  reviewed: boolean;
  format: 'structured' | 'markdown' | 'none';
  summary: SnapshotItem[];
  decisions: SnapshotItem[];
  actions: SnapshotAction[];
  /** Titles only. */
  topics: string[];
  /** Markdown canonical only, cut to LIMITS.markdownCanonical with '…(생략)'. */
  markdown: string | null;
  /** Full canonical body markdown ('' for none). Used by dry runs; NEVER put into the prompt. */
  canonicalMarkdown: string;
  speakers: { label: string; sample: string }[];
  /** FNV-1a hex of: canonical block text + frontmatter title/project + transcript speaker set. */
  fingerprint: string;
}
export interface AssistantSnapshot {
  scope: 'meeting' | 'global';
  today: string;
  meeting: MeetingSnapshot | null;
  glossary: { term: string; variants: string[]; category: string | null }[];
  projects: string[];
  people: string[];
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function meetingFingerprint(canonicalBlock: string, title: string, project: string | null, speakers: string[]): string {
  return fnv1a([canonicalBlock, title, project ?? '', [...speakers].sort().join('\u0001')].join('\u0000'));
}

function today(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function speakerLabels(t: { utterances: { speaker?: string | null }[] } | null): string[] {
  if (!t) return [];
  const set = new Set<string>();
  for (const u of t.utterances) if (u.speaker) set.add(u.speaker);
  return [...set];
}

/** Re-reads the note and hashes the same inputs as the snapshot fingerprint. */
export async function currentFingerprint(deps: AppDeps, meetingPath: string): Promise<string> {
  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  const text = await deps.vault.read(meetingPath);
  const block = text === null ? '' : (findBlock(text, BLOCK.canonical, meetingPath)?.content ?? '');
  return meetingFingerprint(block, doc.frontmatter.title, doc.frontmatter.project, speakerLabels(transcript));
}

const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

async function buildMeeting(deps: AppDeps, meetingPath: string): Promise<MeetingSnapshot> {
  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  if (doc.frontmatter.movingFrom !== null) {
    throw new InvalidInputError('프로젝트 이동이 끝나지 않은 회의입니다. 잠시 뒤 다시 시도해 주세요.');
  }
  const raw = await deps.vault.read(meetingPath);
  const block = raw === null ? '' : (findBlock(raw, BLOCK.canonical, meetingPath)?.content ?? '');
  const canon = doc.canonical;
  const substantive = canon !== null && canon.origin.kind !== 'placeholder';
  const fm = doc.frontmatter;
  const labels = speakerLabels(transcript);

  const m: MeetingSnapshot = {
    path: meetingPath,
    name: doc.name,
    title: fm.title,
    date: fm.date,
    project: fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : null,
    reviewed: fm.status === 'reviewed',
    format: 'none',
    summary: [],
    decisions: [],
    actions: [],
    topics: [],
    markdown: null,
    canonicalMarkdown: '',
    speakers: [],
    fingerprint: meetingFingerprint(block, fm.title, fm.project, labels),
  };
  if (canon && substantive) {
    m.canonicalMarkdown = canon.markdown;
    if (canon.format === 'structured' && canon.summary) {
      const s = canon.summary;
      m.format = 'structured';
      m.summary = s.summary.map((t, i) => ({ ref: `S${i + 1}`, text: t }));
      m.decisions = s.decisions.map((d, i) => ({ ref: `D${i + 1}`, text: d.text }));
      m.actions = s.actionItems.map((a, i) => ({
        ref: `A${i + 1}`,
        id: a.id,
        task: a.task,
        owner: a.owner,
        due: a.due,
        done: a.done,
      }));
      m.topics = s.topics.slice(0, LIMITS.topics).map((t) => t.title);
    } else {
      m.format = 'markdown';
      m.markdown =
        canon.markdown.length > LIMITS.markdownCanonical ? `${canon.markdown.slice(0, LIMITS.markdownCanonical)}…(생략)` : canon.markdown;
    }
  }
  if (transcript) {
    m.speakers = listSpeakers(transcript, 1)
      .slice(0, LIMITS.speakers)
      .map((s) => ({ label: s.label, sample: cut((s.samples[0]?.text ?? '').replace(/\s+/g, ' '), LIMITS.speakerSample) }));
  }
  return m;
}

export async function buildSnapshot(deps: AppDeps, scope: { meetingPath: string } | null): Promise<AssistantSnapshot> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const meeting = scope ? await buildMeeting(deps, scope.meetingPath) : null;

  const g = await readGlossary(deps.vault, root);
  const glossary: AssistantSnapshot['glossary'] = [];
  let chars = 0;
  for (const e of g.parsed.entries) {
    if (glossary.length >= LIMITS.glossaryEntries) break;
    const size = e.term.length + e.variants.reduce((n, v) => n + v.length, 0);
    if (chars + size > LIMITS.glossaryChars) break;
    chars += size;
    glossary.push({ term: e.term, variants: [...e.variants], category: e.category });
  }
  const projects = (await listProjects(deps.vault, root)).slice(0, LIMITS.projects);
  const people = (await listPeople(deps.vault, root)).slice(0, LIMITS.people);
  return { scope: scope ? 'meeting' : 'global', today: today(deps.now()), meeting, glossary, projects, people };
}
