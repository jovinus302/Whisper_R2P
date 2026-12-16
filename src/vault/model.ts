/**
 * Module-internal shared types for src/vault, src/llm, src/context, src/share.
 * Owned by package A. Never import 'obsidian' here.
 */
import type { MeetingMeta, R2PSettings, Transcript } from '../types';

// ---------------------------------------------------------------- constants

export const PIPELINE_VERSION = 1;
/** Project name used when no project could be determined. Never gets a project note or context update. */
export const UNSORTED_PROJECT = 'Unsorted';
/** Speaker labels that are not real people: never wikilinked, never get People stubs. */
export const SPEAKER_LABEL_RE = /^(?:화자|참석자|Speaker|SPEAKER_?)\s?\d+$/;

/** 'YYYY-MM-DD' in local time. */
export type IsoDate = string;
/** 'YYYY-MM-DDTHH:mm:ss' in local time, no zone suffix. */
export type IsoDateTime = string;

// ---------------------------------------------------------------- configuration

export interface NotesConfig {
  rootFolder: string;
  recentMeetings: number;
  /** Char budget for the CONTEXT part of the summarization prompt (transcript excluded, never truncated). */
  maxPromptChars: number;
  saveTranscript: boolean;
  outputLanguage: string;
  models: { summarize: string; light: string; advise: string };
  contextPackMaxChars: number;
  stateHistoryMax: number;
  resolvedRetentionDays: number;
  packDecisions: number;
  packMeetings: number;
  indexRecentMeetings: number;
  /** Let the summarizer name a meeting titled by a placeholder (undefined = true). */
  autoTitle?: boolean;
  /** Create a new project automatically under the strict rule (undefined = true). */
  autoCreateProject?: boolean;
  /** Review Intelligence (undefined = the review stage is off; `notesConfigFromSettings` always sets it). */
  reviewIntel?: { enabled: boolean; myProjects: string[] };
}

export const NOTES_DEFAULTS = {
  contextPackMaxChars: 30000,
  stateHistoryMax: 10,
  resolvedRetentionDays: 30,
  packDecisions: 20,
  packMeetings: 3,
  indexRecentMeetings: 10,
};

export function notesConfigFromSettings(s: R2PSettings, overrides: Partial<NotesConfig> = {}): NotesConfig {
  return {
    rootFolder: s.rootFolder,
    recentMeetings: s.recentMeetings,
    maxPromptChars: s.maxPromptChars,
    saveTranscript: s.saveTranscript,
    outputLanguage: s.outputLanguage,
    models: { summarize: s.llm.summarizeModel, light: s.llm.lightModel, advise: s.llm.adviseModel },
    autoTitle: s.autoTitle !== false,
    autoCreateProject: s.autoCreateProject !== false,
    reviewIntel: {
      enabled: s.reviewIntel?.enabled !== false,
      myProjects: Array.isArray(s.reviewIntel?.myProjects) ? s.reviewIntel.myProjects.filter((p) => typeof p === 'string' && p.trim() !== '') : [],
    },
    ...NOTES_DEFAULTS,
    ...overrides,
  };
}

// ---------------------------------------------------------------- meeting summary

/** Timestamps everywhere are seconds from the start of the meeting (transcript time). */
export interface Decision {
  text: string;
  /** Speaker who stated/confirmed the decision, exactly as in the transcript, or null. */
  decidedBy: string | null;
  timestamps: number[];
}

/** An explicit correction / anti-misreading: "notThis 가 아니라 butThis". */
export interface Clarification {
  speaker: string | null;
  notThis: string;
  butThis: string;
  timestamps: number[];
}

/** Shared by the canonical summary (meeting note) and the open-actions block of the project note. */
export interface ActionItem {
  /** Obsidian block id without the caret, e.g. 'a-20261130-1400-1'. */
  id: string;
  task: string;
  owner: string | null;
  ownerInferred: boolean;
  due: IsoDate | null;
  done: boolean;
  doneDate: IsoDate | null;
  timestamps: number[];
  /** Meeting note name (no extension) the item came from; null inside the meeting note itself. */
  sourceNote: string | null;
  /** Meeting note name where it was resolved; null if open or resolved without a meeting. */
  resolvedIn: string | null;
  /** Raw history sub-line texts (project note only), oldest first. */
  history: string[];
}

export interface DiscussionPoint {
  speaker: string | null;
  text: string;
  timestamps: number[];
}

export interface DiscussionTopic {
  title: string;
  timestamps: number[];
  points: DiscussionPoint[];
}

/** A mis-transcription fixed inside the summary (the transcript itself is never changed). */
export interface CorrectionApplied {
  heard: string;
  corrected: string;
  basis: string;
}

export interface MeetingSummary {
  /** 5-10 lines. */
  summary: string[];
  clarifications: Clarification[];
  decisions: Decision[];
  actionItems: ActionItem[];
  topics: DiscussionTopic[];
  openQuestions: string[];
  followUps: string[];
  corrections: CorrectionApplied[];
  /** Real person names detected (never speaker labels). Not rendered in the canonical body. */
  attendeesDetected: string[];
  /** Person names not in People/ (attendees or action owners). Not rendered in the canonical body. */
  newPeople: string[];
  /** Suggested new project name or null. Informational only; not rendered. */
  newProject: string | null;
}

export interface SummarizeResult {
  summary: MeetingSummary;
  /** Cleaned model-proposed meeting title, or null (missing / unusable). */
  meetingTitle: string | null;
  model: string;
  warnings: string[];
  repaired: boolean;
  usage: { promptTokens: number; completionTokens: number } | null;
  /** The model's meeting-kind guess (list spelling), or null (none, unusable, or the kind list was not sent). */
  kindGuess: { kind: string; confidence: 'high' | 'medium' | 'low' } | null;
}

/** How the kind of a meeting was decided (declared here to keep the layer direction kinds -> vault). */
export interface KindDecision {
  /** null = undecided. */
  kind: string | null;
  method: 'rule' | 'fallback-rule' | 'llm' | 'manual' | 'kept' | 'none';
  confidence: 'high' | 'medium' | 'low' | null;
  /** Korean one-liner. */
  reason: string;
  matchedBy: string | null;
}

// ---------------------------------------------------------------- analyses, canonical, history

export type AskScope = 'summary' | 'transcript';

export type AnalysisOrigin =
  | { kind: 'pasted'; source: 'chatgpt' | 'claude' | 'other'; label: string | null }
  | { kind: 'asked'; model: string; scope: AskScope };

export interface AnalysisEntry {
  /** 'an-YYYYMMDD-N', unique within the meeting note. */
  id: string;
  origin: AnalysisOrigin;
  question: string | null;
  date: IsoDateTime;
  model: string | null;
  /** Verbatim text (CRLF normalised to LF, trailing blank lines removed). */
  text: string;
}

export type CanonicalOrigin =
  | { kind: 'pipeline'; model: string; at: IsoDateTime; source?: 'minutes'; mode?: 'verbatim' }
  | { kind: 'promoted'; analysisId: string; from: AnalysisOrigin; model: string | null; at: IsoDateTime }
  | { kind: 'placeholder'; reason: string; at: IsoDateTime };

export type CanonicalFormat = 'structured' | 'markdown';

export interface CanonicalRecord {
  origin: CanonicalOrigin;
  /** 'structured' = rendered from MeetingSummary; 'markdown' = promoted analysis text or placeholder. */
  format: CanonicalFormat;
  /** Body markdown (unescaped), without the meta line and the header callout line. */
  markdown: string;
  /** Parsed back when format is 'structured' and the grammar matches; otherwise null. */
  summary: MeetingSummary | null;
}

export type HistoryReason = 'reprocess' | 'promote' | 'correct';

export interface HistoryEntry {
  /** 'h-YYYYMMDD-N', unique within the meeting note. */
  id: string;
  replacedAt: IsoDateTime;
  reason: HistoryReason;
  previous: CanonicalRecord;
}

// ---------------------------------------------------------------- meeting note document

export type MeetingStatus = 'auto' | 'reviewed';

export interface MeetingFrontmatter {
  date: IsoDate;
  start: string | null;
  durationMin: number | null;
  title: string;
  /** `title_auto: true`: the title was generated by the summarizer. */
  titleAuto: boolean;
  /** `project_auto: true`: the project was chosen automatically. */
  projectAuto: boolean;
  /** `moving_from`: set while a project move is unfinished (plain name of the project the meeting left). */
  movingFrom: string | null;
  /** Plain project name (wikilink brackets stripped) or null if absent. */
  project: string | null;
  /** `meeting_kind`: absent = never classified; `미지정` = cleared by the user; else the kind name. */
  meetingKind: string | null;
  /** `meeting_kind_auto: true`: the kind was decided automatically. */
  meetingKindAuto: boolean;
  /** Project the classifier proposed for an Unsorted meeting (`suggested_project`); absent on older notes. */
  suggestedProject?: string;
  /** `summary_stale: speakers`: speakers were changed in parts of the transcript after the summary was made. */
  summaryStale?: 'speakers';
  /** `summary_speakers: generic`: the current summary is based on unnamed speaker labels (a speaker assignment that names them all re-makes it once, automatically). */
  summarySpeakers?: 'generic';
  /** `source_kind: minutes`: imported from already-written minutes; the transcript note holds the original. */
  sourceKind?: 'minutes';
  /** `role_map`: role -> person name given when the minutes were imported (reused by a re-summary). */
  roleMap?: Record<string, string>;
  /** Plain names (brackets stripped). */
  attendees: string[];
  attendeesInferred: boolean;
  /** `term_fixes`: "wrong → right" pairs applied to this meeting (audit + reapplied on reprocess). */
  termFixes: string[];
  /** Transcript note name (brackets stripped) or null. */
  transcript: string | null;
  sourceFile: string | null;
  fingerprint: string | null;
  transcription: string | null;
  summaryModel: string | null;
  status: MeetingStatus;
  pipelineVersion: number | null;
}

export interface MeetingDoc {
  path: string;
  /** File name without '.md'. */
  name: string;
  frontmatter: MeetingFrontmatter;
  canonical: CanonicalRecord | null;
  analyses: AnalysisEntry[];
  history: HistoryEntry[];
  transcriptPath: string | null;
  /** Non-fatal parse problems (e.g. an unparseable entry skipped). */
  warnings: string[];
}

export interface MeetingRef {
  name: string;
  path: string;
  date: IsoDate;
  /** Only set by the inbox listing, from the `suggested_project` frontmatter key. */
  suggestedProject?: string;
}

// ---------------------------------------------------------------- project context

export interface DecisionLogEntry {
  date: IsoDate;
  text: string;
  sourceNote: string;
  analysisId: string | null;
}

export interface StateHistoryEntry {
  /** 's-YYYYMMDD-N'. */
  id: string;
  replacedAt: IsoDateTime;
  /** What produced the replaced state: meeting note name, 'advice:<adviceId>', or null. */
  source: string | null;
  text: string;
}

export interface MeetingLink {
  date: IsoDate;
  name: string;
}

export interface ProjectContext {
  project: string;
  path: string;
  updated: IsoDate | null;
  lastMeeting: string | null;
  state: string;
  stateSource: string | null;
  stateHistory: StateHistoryEntry[];
  /** Chronological, oldest first. */
  decisions: DecisionLogEntry[];
  /** All parsed action items in the actions block (open and done-not-yet-pruned), in block order. */
  actions: ActionItem[];
  /** Raw text of the user-owned '## 용어집' section (empty string if absent). */
  glossary: string;
  /** Newest first. */
  meetings: MeetingLink[];
}

export type ContextUpdateSource =
  | { kind: 'meeting'; meetingNote: string; meetingDate: IsoDate }
  | { kind: 'approved'; meetingNote: string; adviceId: string; analysisId: string; changeIds: string[] };

export interface ActionUpdate {
  id: string;
  task: string | null;
  owner: string | null;
  ownerInferred: boolean | null;
  due: IsoDate | null;
  evidence: string;
}

export interface ContextUpdate {
  project: string;
  source: ContextUpdateSource;
  /** Date stamped on new decision-log lines and resolutions. */
  date: IsoDate;
  /** Full replacement of the current state; null = keep. */
  newState: string | null;
  addDecisions: { text: string; analysisId: string | null }[];
  addActions: ActionItem[];
  resolveActions: { id: string; evidence: string }[];
  updateActions: ActionUpdate[];
  linkMeeting: MeetingLink | null;
  /** True when this update re-derives an earlier run of the same meeting (reprocess / assign): dedupe fuzzily, withdraw stale actions. */
  replacesEarlierRun?: boolean;
  /**
   * Actions the PREVIOUS run of this meeting derived. With `replacesEarlierRun`, only these may be withdrawn, and only
   * while the project line still equals what was derived (task, owner, due). Absent = nothing is withdrawn.
   */
  withdrawCandidates?: ActionItem[];
  /**
   * With `replacesEarlierRun`: ids that already belonged to an earlier run. When the project note already links this
   * meeting, such an id missing from the project note was pruned or deleted by hand and is not appended again.
   */
  previousActionIds?: string[];
}

export interface ContextUpdateReport {
  stateChanged: boolean;
  decisionsAdded: number;
  decisionsSkippedDuplicate: number;
  actionsAdded: string[];
  actionsSkippedExisting: string[];
  actionsResolved: string[];
  actionsUpdated: string[];
  actionsPruned: string[];
  unknownActionIds: string[];
  /** Earlier actions of the same meeting that a re-derived run no longer contains (removed from the project note). */
  actionsWithdrawn: string[];
  /**
   * Brand-new action ids of a reprocess that were not appended because a later meeting already updated the project
   * (they stay in the meeting note's canonical summary).
   */
  actionsHeldBack: string[];
}

export interface ContextWriteResult {
  project: string;
  path: string;
  changed: boolean;
  written: string[];
  report: ContextUpdateReport;
}

// ---------------------------------------------------------------- context selection

export interface ContextMeetingExcerpt {
  name: string;
  date: IsoDate;
  /** Sections 요약 + 해석 주의 + 결정사항 of the canonical (or a capped prefix for markdown canonicals). */
  text: string;
}

export interface SelectedContext {
  project: string;
  isUnsorted: boolean;
  profile: string;
  state: string;
  openActions: ActionItem[];
  glossary: string;
  /** Newest first. */
  recentMeetings: ContextMeetingExcerpt[];
  /** Exact existing People/ note names. */
  people: string[];
  /** Exact existing project names (registry). */
  projects: string[];
  /** Human-readable notes about what was trimmed to fit the budget. */
  trimmed: string[];
  /** Total chars of renderContextForPrompt(this). */
  chars: number;
}

export interface ProjectChoice {
  project: string;
  /** True only for method 'meta' (the user named a project that does not exist yet); automatic choices create one only through `autoCreated` (see decideAutoCreate). */
  isNew: boolean;
  method: 'meta' | 'llm' | 'fallback';
  confidence: 'high' | 'medium' | 'low' | null;
  reason: string;
  /** For an Unsorted meeting: a project name the model (or summary) proposes; informational, never filed into automatically. */
  suggestedProject?: string;
  /** Confidence / is_new of the classifier's proposal for a name that is not an existing project (auto-create rule). */
  suggestedConfidence?: 'high' | 'medium' | 'low';
  suggestedIsNew?: boolean;
  /** The project was created automatically for this meeting (kept across a resume). */
  autoCreated?: boolean;
}

// ---------------------------------------------------------------- advice and proposed changes

export interface Evidence {
  quote: string;
  timestamp: number | null;
  /** True if the quote was found in the transcript by normalised substring match. */
  verified: boolean;
}

export type ChangeKind =
  | 'add_decision'
  | 'add_action'
  | 'resolve_action'
  | 'update_action'
  | 'update_state'
  | 'promote_to_canonical'
  | 'correct_summary'
  | 'keep_as_analysis';

export const CHANGE_KIND_LABELS: Record<ChangeKind, string> = {
  add_decision: '결정 추가',
  add_action: '액션 추가',
  resolve_action: '액션 완료 처리',
  update_action: '액션 수정',
  update_state: '현재 상태 갱신',
  promote_to_canonical: '기준 정리본으로 승격',
  correct_summary: '정리본 수정',
  keep_as_analysis: '추가 분석으로만 보관',
};

interface ChangeBase {
  /** 'r<revision>c<n>', unique within one Advice. */
  id: string;
  /** Korean one-line label for the UI, e.g. '결정 추가: 베타 출시는 1월로 확정'. */
  label: string;
  rationale: string;
  evidence: Evidence[];
}

export type ProposedChange =
  | (ChangeBase & { kind: 'add_decision'; text: string })
  | (ChangeBase & { kind: 'add_action'; task: string; owner: string | null; ownerInferred: boolean; due: IsoDate | null })
  | (ChangeBase & { kind: 'resolve_action'; actionId: string; actionTask: string })
  | (ChangeBase & {
      kind: 'update_action';
      actionId: string;
      actionTask: string;
      task: string | null;
      owner: string | null;
      ownerInferred: boolean | null;
      due: IsoDate | null;
    })
  | (ChangeBase & { kind: 'update_state'; newState: string; previousState: string })
  | (ChangeBase & { kind: 'promote_to_canonical'; analysisId: string })
  | (ChangeBase & { kind: 'correct_summary'; corrections: SummaryCorrection[] })
  | (ChangeBase & { kind: 'keep_as_analysis'; analysisId: string });

/** A targeted fix of the canonical summary: `find` is copied from it, `replace` is the corrected wording. */
export interface SummaryCorrection {
  find: string;
  replace: string;
  /** How many places `find` occurs in the canonical (all are replaced). */
  occurrences: number;
}

export interface DroppedChange {
  kind: string;
  reason: string;
  raw: unknown;
}

export interface AdviceTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface Advice {
  /** 'adv-YYYYMMDDHHmmss' from the time of revision 0; kept across revisions. */
  id: string;
  revision: number;
  meetingPath: string;
  meetingNote: string;
  analysisId: string;
  /** Null when the meeting is Unsorted (then no context changes are offered). */
  project: string | null;
  model: string;
  createdAt: IsoDateTime;
  /** Free-form markdown prose in the output language. */
  prose: string;
  changes: ProposedChange[];
  dropped: DroppedChange[];
  /** Turns AFTER the initial user message: assistant JSON text, user instruction, assistant JSON text, ... */
  conversation: AdviceTurn[];
}

export interface AdviseInput {
  meeting: MeetingDoc;
  analysis: AnalysisEntry;
  transcript: Transcript | null;
  project: ProjectContext | null;
  model: string;
  outputLanguage: string;
}

export interface AskResult {
  question: string;
  scope: AskScope;
  model: string;
  answer: string;
  createdAt: IsoDateTime;
}

// ---------------------------------------------------------------- clipboard

export type ClipboardKind =
  | { kind: 'summary' }
  | { kind: 'transcript' }
  | { kind: 'summary+context' }
  | { kind: 'transcript-range'; fromSec: number; toSec: number }
  | { kind: 'transcript-speakers'; speakers: string[] };

export const CLIPBOARD_KIND_LABELS: Record<ClipboardKind['kind'], string> = {
  summary: '정리본',
  transcript: '전사 전문',
  'summary+context': '정리본 + 프로젝트 맥락',
  'transcript-range': '전사 일부 (시간 범위)',
  'transcript-speakers': '전사 일부 (화자별)',
};

export interface ClipboardInput {
  meeting: MeetingDoc;
  transcript: Transcript | null;
  project: ProjectContext | null;
}

// ---------------------------------------------------------------- write inputs and results

export interface WriteMeetingInput {
  meta: MeetingMeta;
  transcript: Transcript;
  /** Null = summarization failed; a placeholder canonical is written. */
  summary: MeetingSummary | null;
  summaryModel: string;
  /** Reason shown in the placeholder when summary is null. */
  summaryFailure: string | null;
  /** Minutes verbatim import: the canonical is this text (format markdown), no summary. */
  verbatimMarkdown?: string;
  /** `meta.title` was generated by the summarizer: new notes get `title_auto: true`. */
  titleAuto?: boolean;
  /** The project was chosen automatically (new notes get `project_auto: true`). */
  projectAuto?: boolean;
  /** Resolved project name (UNSORTED_PROJECT allowed). */
  project: string;
  /** Suggested project for an Unsorted meeting; stored as `suggested_project` (ignored for a real project). */
  suggestedProject?: string;
  /** Meeting kind to store (`meeting_kind` + `meeting_kind_auto`); null/undefined = do not touch. */
  meetingKind?: { name: string; auto: boolean } | null;
  /** Existing meeting note path to reprocess, or null to create new notes. */
  reprocessPath: string | null;
  /** Allow replacing the canonical of a 'reviewed' note. */
  force: boolean;
  /** Exact existing People/ names (for linking and stub decisions). */
  people: string[];
  saveTranscript: boolean;
  /** Reprocess only: earlier action items of the same meeting held elsewhere (project note); their ids are reused for the same task. */
  priorActions?: ActionItem[];
  now: Date;
}

export interface WriteMeetingResult {
  meetingPath: string;
  meetingNote: string;
  /** The frontmatter title written (the existing one on a reprocess). */
  title: string;
  transcriptPath: string | null;
  /** True when an existing orphan transcript note with the same fingerprint was adopted instead of written. */
  transcriptReused: boolean;
  /** Summary with final action ids (null if placeholder). */
  summary: MeetingSummary | null;
  replacedCanonical: boolean;
  /** The existing note's date on reprocess, `meta.date` otherwise. */
  meetingDate: IsoDate;
  /** Reprocess: 'none' (same transcript), 'created' (first transcript note), 'new-version' (old note kept untouched). */
  transcriptChange: 'none' | 'created' | 'new-version';
  peopleCreated: string[];
  /** Every path written, in write order. */
  written: string[];
  warnings: string[];
}

export interface AttachResult {
  entry: AnalysisEntry;
  written: string[];
}

export interface PromoteResult {
  meetingPath: string;
  historyId: string | null;
  written: string[];
}

export interface ApplyResult {
  applied: string[];
  skipped: { id: string; reason: string }[];
  written: string[];
  context: ContextUpdateReport | null;
  warnings: string[];
}

export interface ProcessMeetingResult {
  project: ProjectChoice;
  meeting: WriteMeetingResult;
  context: ContextWriteResult | null;
  written: string[];
  warnings: string[];
  /** Set when summarization failed and a placeholder canonical was written. */
  summaryError: NotesError | null;
  /** How the meeting kind was decided; null when the kind feature is off. */
  kind: KindDecision | null;
}

export interface ScaffoldResult {
  written: string[];
  skipped: string[];
}

// ---------------------------------------------------------------- errors

export type NotesErrorCode =
  | 'llm-call'
  | 'llm-output'
  | 'canonical-locked'
  | 'not-found'
  | 'parse'
  | 'approval'
  | 'write'
  | 'invalid-input';

export class NotesError extends Error {
  readonly code: NotesErrorCode;
  readonly cause: unknown;
  constructor(code: NotesErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'NotesError';
    this.code = code;
    this.cause = cause;
  }
}

/** Transport failure of LlmClient.chat (no retry here; the gateway client owns retries). */
export class LlmCallError extends NotesError {
  readonly stage: string;
  constructor(stage: string, message: string, cause?: unknown) {
    super('llm-call', message, cause);
    this.name = 'LlmCallError';
    this.stage = stage;
  }
}

/** Output still invalid after the single repair retry. */
export class LlmOutputError extends NotesError {
  readonly stage: string;
  readonly issues: string[];
  /** Last raw text, truncated to 2000 chars. */
  readonly rawText: string;
  constructor(stage: string, issues: string[], rawText: string) {
    super('llm-output', `${stage}: LLM output invalid after repair retry (${issues.slice(0, 3).join('; ')})`);
    this.name = 'LlmOutputError';
    this.stage = stage;
    this.issues = issues;
    this.rawText = rawText.slice(0, 2000);
  }
}

export class CanonicalLockedError extends NotesError {
  readonly path: string;
  constructor(path: string) {
    super('canonical-locked', `${path}: status is reviewed; refusing to replace the canonical summary without force`);
    this.name = 'CanonicalLockedError';
    this.path = path;
  }
}

export class NoteNotFoundError extends NotesError {
  readonly path: string;
  constructor(path: string) {
    super('not-found', `${path}: note not found`);
    this.name = 'NoteNotFoundError';
    this.path = path;
  }
}

export class NoteParseError extends NotesError {
  readonly path: string;
  constructor(path: string, reason: string) {
    super('parse', `${path}: ${reason}`);
    this.name = 'NoteParseError';
    this.path = path;
  }
}

export class ApprovalError extends NotesError {
  readonly unknownIds: string[];
  constructor(unknownIds: string[]) {
    super('approval', `unknown change ids: ${unknownIds.join(', ')}`);
    this.name = 'ApprovalError';
    this.unknownIds = unknownIds;
  }
}

export class VaultWriteError extends NotesError {
  readonly path: string;
  /** Paths successfully written before the failure, in order. */
  readonly written: string[];
  constructor(path: string, written: string[], cause: unknown) {
    super('write', `${path}: write failed`, cause);
    this.name = 'VaultWriteError';
    this.path = path;
    this.written = written;
  }
}

export class InvalidInputError extends NotesError {
  constructor(message: string) {
    super('invalid-input', message);
    this.name = 'InvalidInputError';
  }
}
