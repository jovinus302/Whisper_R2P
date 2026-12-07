/**
 * Review Intelligence: shared types, labels and pure helpers.
 *
 * Review signals (one note per meeting) are the source of truth. Criteria and reviewer notes are rebuilt from them
 * deterministically; Project Insights hold one entry per source meeting; pre-reviews are made on demand.
 */
import type { IsoDate, IsoDateTime } from '../vault/model';
import { SPEAKER_LABEL_RE, UNSORTED_PROJECT } from '../vault/model';
import { normalizeForCompare, truncateChars } from '../vault/markdown';
import { escapePayload } from '../vault/blocks';

export type SpeakerRole = 'reviewer' | 'presenter' | 'other' | 'unknown';
export type SignalKind = 'concern' | 'question' | 'direction' | 'criterion' | 'praise';
export type SignalScope = 'general' | 'specific';
export type Importance = 'high' | 'medium' | 'low';
export type Rating = 'strong' | 'weak' | 'unknown';

export const SPEAKER_ROLES: readonly SpeakerRole[] = ['reviewer', 'presenter', 'other', 'unknown'];
export const SIGNAL_KINDS: readonly SignalKind[] = ['concern', 'question', 'direction', 'criterion', 'praise'];
export const SIGNAL_SCOPES: readonly SignalScope[] = ['general', 'specific'];
export const IMPORTANCES: readonly Importance[] = ['high', 'medium', 'low'];
export const RATINGS: readonly Rating[] = ['strong', 'weak', 'unknown'];

export const ROLE_LABELS: Record<SpeakerRole, string> = { reviewer: '리뷰어', presenter: '발표자', other: '기타', unknown: '역할 미상' };
export const KIND_LABELS: Record<SignalKind, string> = {
  concern: '우려',
  question: '질문',
  direction: '방향 제시',
  criterion: '평가 기준',
  praise: '긍정 평가',
};
export const SCOPE_LABELS: Record<SignalScope, string> = { general: '일반', specific: '이 프로젝트 한정' };
export const IMPORTANCE_LABELS: Record<Importance, string> = { high: '높음', medium: '보통', low: '낮음' };
export const RATING_LABELS: Record<Rating, string> = { strong: '강함', weak: '약함', unknown: '판단 불가' };

/** Caps applied to everything the model returns (chars, or items per list). */
export const LIMITS = {
  signals: 30,
  statement: 300,
  quote: 200,
  criterionName: 40,
  definition: 200,
  speaker: 60,
  insights: 6,
  questions: 6,
  insightTitle: 80,
  insightText: 400,
  assessments: 20,
  risks: 8,
  preReviewQuestions: 10,
  preparation: 10,
  preReviewText: 400,
} as const;

/** One review signal of one meeting. */
export interface ReviewSignal {
  /** 'rs-<meeting hash>-<n>', unique within the vault as long as meeting names are. */
  id: string;
  /** Speaker label exactly as in the transcript, or null when unknown. */
  speaker: string | null;
  role: SpeakerRole;
  kind: SignalKind;
  /** One sentence. */
  statement: string;
  /** Criterion name (a key of the accumulated criteria). */
  criterion: string;
  scope: SignalScope;
  /** Short quote from the transcript or summary; null when none was given or it was dropped. */
  quote: string | null;
  /** Seconds from the start of the meeting, or null. */
  timestamp: number | null;
  /** The quote was found in the transcript or the summary. */
  verified: boolean;
}

export interface CriterionDef {
  name: string;
  definition: string;
}

/** Content of one `Review Signals` note. */
export interface SignalNoteData {
  /** Meeting note name (no extension). */
  meeting: string;
  /** Project name; UNSORTED_PROJECT for an unfiled meeting. */
  project: string;
  date: IsoDate;
  title: string;
  model: string | null;
  updated: IsoDateTime;
  /** Definitions of the criteria the signals of this note use (copied from the known list or new). */
  criteria: CriterionDef[];
  signals: ReviewSignal[];
  /**
   * The meeting's kind (`meeting_kind` of the meeting note, see src/kinds); null = none. Absent = leave the stored
   * value as it is (older notes, callers that do not know it).
   */
  meetingKind?: string | null;
}

export interface ParsedSignalNote extends SignalNoteData {
  path: string;
  /** Note name (no extension). */
  name: string;
  warnings: string[];
}

/** One transferable lesson for one of the user's projects. */
export interface Insight {
  importance: Importance;
  title: string;
  /** Ids of the source meeting's signals this insight is based on (at least one). */
  signalIds: string[];
  otherReview: string;
  whyApplies: string;
  response: string;
}

/** All insights one source meeting produced for one of the user's projects. */
export interface InsightEntry {
  /** 'ri-<hash of source meeting>'. */
  id: string;
  /** Source meeting note name. */
  source: string;
  sourceTitle: string;
  sourceProject: string;
  date: IsoDate;
  /** Signal note name the insights cite. */
  signalNote: string;
  insights: Insight[];
  questions: string[];
  model: string | null;
  at: IsoDateTime;
}

export interface PreReviewQuestion {
  id: string;
  question: string;
  criterion: string | null;
  why: string;
}

export interface PreReviewRisk {
  id: string;
  text: string;
  criterion: string | null;
}

export interface PreReviewAssessment {
  criterion: string;
  rating: Rating;
  reason: string;
}

export interface PreReviewData {
  project: string;
  created: IsoDateTime;
  model: string | null;
  overview: string;
  assessments: PreReviewAssessment[];
  risks: PreReviewRisk[];
  questions: PreReviewQuestion[];
  preparation: string[];
  /**
   * Meetings that already had a signal note when the pre-review was made (it may have used their signals). Such a
   * meeting is never "the real review" this pre-review predicted. Absent in hand-made notes.
   */
  seen?: string[];
}

export interface OutcomeMatch {
  /** Question ('q<n>') or risk ('r<n>') id of the pre-review. */
  expectedId: string;
  signalIds: string[];
  note: string;
}

export interface PreReviewOutcome {
  meeting: string;
  meetingTitle: string;
  signalNote: string;
  at: IsoDateTime;
  summary: string;
  matched: OutcomeMatch[];
  /** Expected ids nothing matched (computed). */
  missed: string[];
  /** Signal ids no expectation matched (computed). */
  unexpected: string[];
}

export interface ParsedPreReview extends PreReviewData {
  path: string;
  name: string;
  outcome: PreReviewOutcome | null;
}

// ---------------------------------------------------------------- helpers

/** djb2 over UTF-16 code units, base36; stable across runs and platforms. */
export function shortHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function signalId(meeting: string, n: number): string {
  return `rs-${shortHash(meeting)}-${n}`;
}

export function insightEntryId(meeting: string): string {
  return `ri-${shortHash(meeting)}`;
}

/** One line, no characters that break a wikilink or heading anchor, capped. '' when nothing is left. */
export function cleanCriterionName(raw: string): string {
  const s = raw
    .replace(/[[\]#|^\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cps = Array.from(s);
  return cps.length > LIMITS.criterionName ? cps.slice(0, LIMITS.criterionName).join('').trim() : s;
}

export function criterionKey(name: string): string {
  return normalizeForCompare(name);
}

/** One line, trimmed and capped with an ellipsis. */
export function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? truncateChars(one, max - 1, '…') : one;
}

/**
 * Role words and placeholders a model (or an undiarized transcript) may give instead of a name. They describe a role,
 * not a person, so they never become a reviewer identity across meetings.
 */
const GENERIC_SPEAKERS = new Set(
  [
    '화자 미상', '미상', '알 수 없음', '알수없음', 'unknown', 'speaker', 'reviewer', 'presenter', 'moderator',
    '화자', '리뷰어', '리뷰위원', '심사위원', '위원', '위원장', '평가위원', '검토자', '발표자', '진행자', '사회자', '참석자',
    '질문자', '청중', '팀장', '팀원', '부장', '과장', '차장', '대리', '사원', '실장', '본부장', '센터장', '상무', '전무',
    '이사', '대표', '임원', '담당자', '책임', '선임', '수석', '매니저', '리더', '교수', '박사', 'pm', 'po', 'pl',
  ].map((w) => normalizeForCompare(w)),
);

/** True for labels that name nobody: '(화자 미상)', bare role words ('리뷰어', '팀장'), '화자3'-style labels. */
export function isGenericSpeaker(speaker: string): boolean {
  const s = speaker.trim();
  if (s === '' || SPEAKER_LABEL_RE.test(s)) return true;
  const bare = s
    .replace(/^[(\[（]\s*/, '')
    .replace(/\s*[)\]）]$/, '')
    .replace(/\s*님$/, '')
    .trim();
  if (bare === '' || SPEAKER_LABEL_RE.test(bare)) return true;
  if (GENERIC_SPEAKERS.has(normalizeForCompare(bare))) return true;
  // '리뷰어 A', '발표자2', 'Reviewer 1'
  return /^(?:리뷰어|발표자|참석자|위원|심사위원|질문자|reviewer|speaker|presenter)\s?(?:[A-Za-z]|\d+)$/i.test(bare);
}

/** Speaker labels like '화자3' and role words are per meeting: never a reviewer identity across meetings. */
export function isNamedSpeaker(speaker: string | null): speaker is string {
  if (speaker === null) return false;
  return !isGenericSpeaker(speaker);
}

/**
 * Model or user text placed as a line inside a managed block: one line, and a `<!-- r2p:` lookalike is escaped like
 * entry bodies are, so the text can never forge a begin/end/meta/entry marker.
 */
export function safeLine(text: string): string {
  return escapePayload(text.replace(/\s+/g, ' ').trim());
}

/** Text used as a wikilink alias: no characters that end or split the link. */
export function linkAlias(text: string): string {
  return text.replace(/[[\]|]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function isUnsortedProject(project: string): boolean {
  return normalizeForCompare(project) === normalizeForCompare(UNSORTED_PROJECT);
}

export function sameProject(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

export function projectLabel(project: string): string {
  return isUnsortedProject(project) ? '미분류' : project;
}

/** Review settings as the pipeline sees them (absent = the review stage is off). */
export interface ReviewIntelConfig {
  enabled: boolean;
  myProjects: string[];
}

export function isMyProject(cfg: ReviewIntelConfig | undefined, project: string): boolean {
  return !!cfg && cfg.myProjects.some((p) => sameProject(p, project));
}
