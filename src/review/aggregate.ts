/**
 * Deterministic aggregation of review signal notes into criteria and reviewer profiles (no model calls). The same
 * input always gives the same output, so delete / move / reprocess only need a rebuild.
 */
import type { IsoDate } from '../vault/model';
import { normalizeForCompare } from '../vault/markdown';
import { escapePayload } from '../vault/blocks';
import { reviewerNoteName, wikilink } from '../vault/paths';
import {
  KIND_LABELS,
  SIGNAL_KINDS,
  criterionKey,
  isNamedSpeaker,
  linkAlias,
  projectLabel,
  type ReviewSignal,
  type SignalKind,
  type SignalNoteData,
} from './model';
import { criterionLink } from './notes';

/** A signal note as the aggregation needs it (`name` = the note's own name, for links). */
export type AggregateNote = SignalNoteData & { name: string };

export interface SignalRef {
  note: string;
  meeting: string;
  title: string;
  project: string;
  date: IsoDate;
  signal: ReviewSignal;
}

export interface CriterionStat {
  key: string;
  name: string;
  definition: string;
  signals: number;
  /** Meeting names, newest first. */
  meetings: string[];
  /** Named reviewers who raised it, most frequent first. */
  reviewers: string[];
  /** Signals by reviewers with only a generic label (화자N). */
  unnamedReviewerSignals: number;
  projects: string[];
  /** Newest first. */
  refs: SignalRef[];
  lastDate: IsoDate;
}

export interface ReviewerStat {
  key: string;
  name: string;
  signals: number;
  meetings: string[];
  projects: string[];
  /** Most frequent first. */
  criteria: { name: string; count: number }[];
  kinds: Record<SignalKind, number>;
  /** Newest first. */
  refs: SignalRef[];
  lastDate: IsoDate;
}

/** Oldest first: definitions and spellings of the first note that used a criterion win (stable over time). */
function chronological(notes: AggregateNote[]): AggregateNote[] {
  return [...notes].sort((a, b) => (a.meeting < b.meeting ? -1 : a.meeting > b.meeting ? 1 : 0));
}

function refsOf(n: AggregateNote): SignalRef[] {
  return n.signals.map((signal) => ({ note: n.name, meeting: n.meeting, title: n.title, project: n.project, date: n.date, signal }));
}

const newestFirst = (a: SignalRef, b: SignalRef): number =>
  a.meeting < b.meeting ? 1 : a.meeting > b.meeting ? -1 : a.signal.id < b.signal.id ? -1 : a.signal.id > b.signal.id ? 1 : 0;

function pushUnique(list: string[], v: string): void {
  if (!list.some((x) => normalizeForCompare(x) === normalizeForCompare(v))) list.push(v);
}

function rankByCount(counts: Map<string, { name: string; count: number }>): { name: string; count: number }[] {
  return [...counts.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function aggregateCriteria(notes: AggregateNote[]): CriterionStat[] {
  const byKey = new Map<string, CriterionStat & { reviewerCounts: Map<string, { name: string; count: number }> }>();
  for (const n of chronological(notes)) {
    const defs = new Map(n.criteria.map((c) => [criterionKey(c.name), c.definition]));
    for (const ref of refsOf(n)) {
      const key = criterionKey(ref.signal.criterion);
      if (key === '') continue;
      let st = byKey.get(key);
      if (!st) {
        st = {
          key,
          name: ref.signal.criterion,
          definition: '',
          signals: 0,
          meetings: [],
          reviewers: [],
          unnamedReviewerSignals: 0,
          projects: [],
          refs: [],
          lastDate: ref.date,
          reviewerCounts: new Map(),
        };
        byKey.set(key, st);
      }
      if (st.definition === '') st.definition = (defs.get(key) ?? '').trim();
      st.signals += 1;
      st.refs.push(ref);
      if (!st.meetings.includes(ref.meeting)) st.meetings.push(ref.meeting);
      pushUnique(st.projects, ref.project);
      if (ref.date > st.lastDate) st.lastDate = ref.date;
      if (ref.signal.role === 'reviewer') {
        if (isNamedSpeaker(ref.signal.speaker)) {
          const rk = normalizeForCompare(ref.signal.speaker);
          const cur = st.reviewerCounts.get(rk);
          st.reviewerCounts.set(rk, { name: ref.signal.speaker.trim(), count: (cur?.count ?? 0) + 1 });
        } else st.unnamedReviewerSignals += 1;
      }
    }
  }
  const out: CriterionStat[] = [];
  for (const st of byKey.values()) {
    const { reviewerCounts, ...rest } = st;
    rest.refs.sort(newestFirst);
    rest.meetings.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    rest.reviewers = rankByCount(reviewerCounts).map((r) => r.name);
    out.push(rest);
  }
  return out.sort((a, b) => b.signals - a.signals || b.meetings.length - a.meetings.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Only speakers with role reviewer and a real name; generic labels (화자N) are per meeting and never merged. */
export function aggregateReviewers(notes: AggregateNote[]): ReviewerStat[] {
  const criterionName = new Map<string, string>();
  for (const c of aggregateCriteria(notes)) criterionName.set(c.key, c.name);
  const byKey = new Map<string, ReviewerStat & { criterionCounts: Map<string, { name: string; count: number }> }>();
  for (const n of chronological(notes)) {
    for (const ref of refsOf(n)) {
      const s = ref.signal;
      if (s.role !== 'reviewer' || !isNamedSpeaker(s.speaker)) continue;
      const key = normalizeForCompare(s.speaker);
      if (key === '') continue;
      let st = byKey.get(key);
      if (!st) {
        const kinds = {} as Record<SignalKind, number>;
        for (const k of SIGNAL_KINDS) kinds[k] = 0;
        st = { key, name: s.speaker.trim(), signals: 0, meetings: [], projects: [], criteria: [], kinds, refs: [], lastDate: ref.date, criterionCounts: new Map() };
        byKey.set(key, st);
      }
      st.name = s.speaker.trim(); // latest spelling (chronological loop)
      st.signals += 1;
      st.kinds[s.kind] += 1;
      st.refs.push(ref);
      if (!st.meetings.includes(ref.meeting)) st.meetings.push(ref.meeting);
      pushUnique(st.projects, ref.project);
      if (ref.date > st.lastDate) st.lastDate = ref.date;
      const ck = criterionKey(s.criterion);
      const cname = criterionName.get(ck) ?? s.criterion;
      const cur = st.criterionCounts.get(ck);
      st.criterionCounts.set(ck, { name: cname, count: (cur?.count ?? 0) + 1 });
    }
  }
  const out: ReviewerStat[] = [];
  for (const st of byKey.values()) {
    const { criterionCounts, ...rest } = st;
    rest.criteria = rankByCount(criterionCounts);
    rest.refs.sort(newestFirst);
    rest.meetings.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    out.push(rest);
  }
  return out.sort((a, b) => b.signals - a.signals || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// ---------------------------------------------------------------- rendering

const MAX_REFS = 8;

/** One line (the whole block content is escaped against marker lookalikes once, in the render functions). */
function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function refLink(r: SignalRef): string {
  return `[[${r.note}|${linkAlias(`${r.date} ${r.title}`)}]]`;
}

/** Block content of the criteria note; no line of it can be read as a marker (it is people's and the model's text). */
export function renderCriteriaBlockContent(stats: CriterionStat[]): string {
  return escapePayload(criteriaMarkdown(stats));
}

function criteriaMarkdown(stats: CriterionStat[]): string {
  if (stats.length === 0) return '아직 쌓인 평가 기준이 없습니다.';
  const out: string[] = [];
  for (const c of stats) {
    if (out.length > 0) out.push('');
    out.push(`### ${oneLine(c.name)}`);
    // model text on a line of its own (escaped with the whole block content below)
    out.push(c.definition.trim() !== '' ? oneLine(c.definition) : '(정의 없음)');
    const who: string[] = c.reviewers.map((r) => `[[${reviewerNoteName(r)}|${linkAlias(r)}]]`);
    if (c.unnamedReviewerSignals > 0) who.push(`이름 미지정 ${c.unnamedReviewerSignals}건`);
    out.push(`- 신호 ${c.signals}개 · 회의 ${c.meetings.length}개${who.length > 0 ? ` · 리뷰어: ${who.join(', ')}` : ''}`);
    out.push(`- 프로젝트: ${c.projects.map(projectLabel).join(', ')}`);
    const seen = new Set<string>();
    const links: string[] = [];
    for (const r of c.refs) {
      if (seen.has(r.note)) continue;
      seen.add(r.note);
      links.push(refLink(r));
      if (links.length >= MAX_REFS) break;
    }
    out.push(`- 최근 신호: ${links.join(', ')}${c.meetings.length > links.length ? ` 외 ${c.meetings.length - links.length}개` : ''}`);
  }
  return out.join('\n');
}

export function renderReviewerBlockContent(r: ReviewerStat | null): string {
  return escapePayload(reviewerMarkdown(r));
}

function reviewerMarkdown(r: ReviewerStat | null): string {
  if (r === null) return '지금은 이 리뷰어의 리뷰 신호가 없습니다 (회의가 지워졌거나 화자 이름이 바뀌었습니다).';
  const kinds = (Object.keys(r.kinds) as SignalKind[]).filter((k) => r.kinds[k] > 0).map((k) => `${KIND_LABELS[k]} ${r.kinds[k]}`);
  const out: string[] = [
    `- 신호 ${r.signals}개 · 회의 ${r.meetings.length}개 · 최근 ${r.lastDate}`,
    `- 프로젝트: ${r.projects.map(projectLabel).join(', ')}`,
    `- 종류: ${kinds.join(', ')}`,
    '',
    '## 자주 보는 기준',
  ];
  for (const c of r.criteria) out.push(`- ${criterionLink(c.name)} ${c.count}회`);
  out.push('', '## 최근 신호');
  for (const ref of r.refs.slice(0, 10)) {
    out.push(`- ${KIND_LABELS[ref.signal.kind]}: ${oneLine(ref.signal.statement)} — ${refLink(ref)}`);
  }
  return out.join('\n');
}

export function reviewerIntro(name: string): string {
  return `리뷰 회의에서 ${oneLine(name)} 님이 짚은 기준과 신호를 모은 노트입니다. 관리 블록 안은 리뷰 신호 노트에서 다시 만들어집니다. 사람 노트: ${wikilink(name)}`;
}

export const CRITERIA_INTRO =
  '리뷰 신호 노트에서 자동으로 다시 만들어지는 평가 기준 목록입니다. 신호가 많은 기준이 위에 있습니다. 관리 블록 밖에 적은 내용은 그대로 둡니다.';
