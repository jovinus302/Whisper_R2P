/**
 * The review stage of the meeting pipeline (also run by the backfill): extract signals -> signal note -> rebuild
 * criteria/reviewers -> cross-project insights for the user's projects -> compare with a pre-review. Every failure
 * becomes a warning; the meeting itself is never touched.
 */
import type { LlmClient, Transcript, VaultAdapter } from '../types';
import type { IsoDate, NotesConfig } from '../vault';
import { LlmCallError, LlmOutputError, NoteParseError, localDateTime, normalizeRoot, signalNoteName } from '../vault';
import { callStructured } from '../llm/structured';
import { renderContextForPrompt, renderTranscriptForPrompt } from '../llm/promptContext';
import { selectContext } from '../context/select';
import { readProjectContext } from '../context/projectStore';
import { meetingStamp } from '../context/meetingOrder';
import { aggregateCriteria } from './aggregate';
import {
  LIMITS,
  isMyProject,
  isUnsortedProject,
  insightEntryId,
  projectLabel,
  sameProject,
  type CriterionDef,
  type InsightEntry,
  type ParsedPreReview,
  type ReviewSignal,
  type SignalNoteData,
} from './model';
import type { ReviewKindContext } from './kindHints';
import { REVIEW_BLOCK, renderOutcomeBlockContent, setOutcomeBlock } from './notes';
import {
  EXTRACT_SCHEMA,
  INSIGHTS_SCHEMA,
  OUTCOME_SCHEMA,
  buildExtractSystem,
  buildExtractUser,
  buildInsightsSystem,
  buildInsightsUser,
  buildOutcomeSystem,
  buildOutcomeUser,
  trimTranscriptText,
} from './prompts';
import {
  clearOutcomesOf,
  dropSignalNote,
  effectiveMyProjects,
  ensureIntelligence,
  listPreReviews,
  liveSignalNotes,
  rebuildAggregates,
  removeInsightEntriesFor,
  serialReviewOp,
  setInsightEntry,
  signalNoteAsParsed,
  writeFile,
  writeSignalNote,
} from './store';
import {
  validateExtraction,
  validateInsights,
  validateOutcome,
  type ExtractJson,
  type InsightsJson,
  type OutcomeJson,
} from './validate';

/** Structurally the pipeline's NotesDeps (declared here so src/review does not import the pipeline). */
export interface ReviewDeps {
  vault: VaultAdapter;
  llm: LlmClient;
  config: NotesConfig;
  now: () => Date;
}

export interface ReviewStageInput {
  meetingNote: string;
  meetingDate: IsoDate;
  title: string;
  /** UNSORTED_PROJECT allowed (then every one of the user's projects counts as "another project"). */
  project: string;
  /** Canonical summary body (markdown). */
  summaryText: string;
  transcript: Transcript | null;
  signal?: { readonly aborted: boolean };
  /**
   * The meeting kind and the role hints of the kinds rules (see `reviewKindContext`): a hint in the extraction prompt;
   * the kind is stored on the signal note. Absent = not known (the stored kind is left as it is).
   */
  kindContext?: ReviewKindContext;
}

export interface ReviewStageResult {
  /** False when the stage is switched off. */
  ran: boolean;
  signals: number;
  /** Insights written across the user's projects. */
  insights: number;
  /** Model calls made (repairs not counted). */
  calls: number;
  /**
   * Set when extraction failed, or a vault error stopped the stage; `written`/`trashed` then still list what was done
   * before. Model failures of later steps (insights, comparison) are only warnings.
   */
  error: string | null;
  written: string[];
  trashed: string[];
  warnings: string[];
}

/** Known criteria shown to the extraction call (most used first). */
export const MAX_KNOWN_CRITERIA = 60;
/** Decisions of the user's project shown to the insights call (newest). */
export const INSIGHT_DECISIONS = 10;

const isModelError = (e: unknown): e is LlmCallError | LlmOutputError => e instanceof LlmCallError || e instanceof LlmOutputError;

function pushAll(list: string[], items: string[]): void {
  for (const i of items) if (!list.includes(i)) list.push(i);
}

/** 'YYYY-MM-DDTHH:mm:ss' from a stored creation time ('T' or space, seconds optional; a date alone = 00:00:00), or null. */
export function normalizeStamp(raw: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw.trim());
  if (!m) return null;
  return `${m[1]}T${m[2] ?? '00'}:${m[3] ?? '00'}:${m[4] ?? '00'}`;
}

/**
 * True when the meeting is "after" the pre-review, i.e. the pre-review is a prediction of it:
 * - a later day: after; an earlier day: never (a backfill of old meetings must not answer a newer pre-review);
 * - the same day: after when the meeting starts later than the pre-review was made; when the name carries no start
 *   time, or carries one that is not later (it often comes from the recording file, not from when the review was
 *   held), it is after when it is processed after the pre-review was made and the pre-review did not already see its
 *   signals (`seen`, recorded when the pre-review was made).
 */
export function preReviewPredates(pre: Pick<ParsedPreReview, 'created' | 'seen'>, meetingNote: string, processedAt: string): boolean {
  const created = normalizeStamp(pre.created);
  const st = meetingStamp(meetingNote);
  if (!created || !st) return false;
  const day = created.slice(0, 10);
  if (st.date !== day) return st.date > day;
  if (st.time !== null && created < `${st.date}T${st.time.slice(0, 2)}:${st.time.slice(2)}:00`) return true;
  if ((pre.seen ?? []).includes(meetingNote)) return false;
  const processed = normalizeStamp(processedAt);
  return processed !== null && created < processed;
}

export interface PreReviewPick {
  pre: ParsedPreReview | null;
  /** Why a pre-review of this project that looked relevant was not used (shown as a stage warning), else null. */
  reason: string | null;
}

/** The latest pre-review of `project` made before the meeting and not yet compared with another meeting. */
export function pickPreReviewFor(pres: ParsedPreReview[], project: string, meetingNote: string, processedAt: string): PreReviewPick {
  const own = [...pres]
    .filter((p) => sameProject(p.project, project))
    .sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0));
  if (own.length === 0) return { pre: null, reason: null };
  const day = meetingStamp(meetingNote)?.date ?? '';
  for (const p of own) {
    if (!preReviewPredates(p, meetingNote, processedAt)) continue;
    if (p.outcome !== null && p.outcome.meeting !== meetingNote) {
      // already answered by another review; only worth saying when that happened the same day (an ambiguous case)
      const reason =
        p.outcome.meeting.slice(0, 10) === day
          ? `‘${p.name}’은 이미 다른 회의(${p.outcome.meeting})와 비교되어 있어 이 회의와는 비교하지 않았습니다.`
          : null;
      return { pre: null, reason };
    }
    return { pre: p, reason: null };
  }
  // pre-reviews of the same day that do not count: say why (the user expects a comparison here)
  const sameDay = own.find((p) => (normalizeStamp(p.created) ?? '').slice(0, 10) === day);
  return {
    pre: null,
    reason: sameDay
      ? `‘${sameDay.name}’은 이 회의보다 나중에 만들어졌거나 이 회의의 리뷰 신호를 이미 반영해 실제 리뷰와 비교하지 않았습니다.`
      : null,
  };
}

function emptyResult(): ReviewStageResult {
  return { ran: false, signals: 0, insights: 0, calls: 0, error: null, written: [], trashed: [], warnings: [] };
}

export function runReviewStage(deps: ReviewDeps, input: ReviewStageInput): Promise<ReviewStageResult> {
  // one result object, so a failure in a later step still reports what was already written
  const res = emptyResult();
  return serialReviewOp(() => runReviewStageNow(deps, input, res)).catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    res.ran = true;
    res.error = msg;
    res.warnings.push(`리뷰 신호 분석 실패 (회의 노트는 저장됨): ${msg}`);
    return res;
  });
}

const CANCELLED_WARNING = '취소 요청으로 리뷰 신호 분석을 건너뛰었습니다 (회의 노트는 저장됨).';

async function runReviewStageNow(deps: ReviewDeps, input: ReviewStageInput, res: ReviewStageResult): Promise<ReviewStageResult> {
  const { vault, llm, config } = deps;
  const rcfg = config.reviewIntel;
  if (!rcfg || !rcfg.enabled) return res;
  res.ran = true;
  const cancelled = (): boolean => input.signal?.aborted === true;
  // the op may have waited in the queue behind a backfill or another meeting: the cancel may have come meanwhile
  if (cancelled()) {
    res.warnings.push(CANCELLED_WARNING);
    return res;
  }
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  pushAll(res.written, await ensureIntelligence(vault, root));

  // known criteria from every OTHER meeting (a reprocess does not reinforce its own earlier names)
  const live = await liveSignalNotes(vault, root);
  const others = live.notes.filter((n) => n.meeting !== input.meetingNote);
  const known: CriterionDef[] = aggregateCriteria(others)
    .slice(0, MAX_KNOWN_CRITERIA)
    .map((c) => ({ name: c.name, definition: c.definition }));
  const myProjects = await effectiveMyProjects(vault, root, rcfg.myProjects);

  const transcriptText = input.transcript ? renderTranscriptForPrompt(input.transcript) : '';
  const trimmed = trimTranscriptText(transcriptText, Math.max(5000, config.maxPromptChars));
  const projectName = projectLabel(input.project);

  if (cancelled()) {
    res.warnings.push(CANCELLED_WARNING);
    return res;
  }
  let extracted: ExtractJson;
  try {
    res.calls += 1;
    extracted = (
      await callStructured<ExtractJson>(llm, {
        stage: 'review-signals',
        model: config.models.summarize,
        system: buildExtractSystem(config.outputLanguage),
        messages: [
          {
            role: 'user',
            content: buildExtractUser({
              meetingNote: input.meetingNote,
              title: input.title,
              project: projectName,
              date: input.meetingDate,
              summaryText: input.summaryText,
              transcriptText: trimmed.text,
              knownCriteria: known,
              ...(input.kindContext ? { kindContext: input.kindContext } : {}),
            }),
          },
        ],
        schemaName: 'review_signals',
        schema: EXTRACT_SCHEMA,
        maxTokens: 6000,
        timeoutMs: 180000,
      })
    ).value;
  } catch (e) {
    if (!isModelError(e)) throw e;
    res.error = e.message;
    res.warnings.push(`리뷰 신호 추출 실패 (회의 노트는 저장됨): ${e.message}`);
    return res;
  }

  const v = validateExtraction(extracted, {
    meetingNote: input.meetingNote,
    transcript: input.transcript,
    summaryText: input.summaryText,
    knownCriteria: known,
  });
  res.warnings.push(...v.warnings);
  res.signals = v.signals.length;

  if (v.signals.length === 0) {
    // not a review (or no longer one after a reprocess): nothing of this meeting may remain
    const dropped = await dropSignalNote(vault, root, input.meetingNote, now, res.warnings);
    res.trashed.push(...dropped.trashed);
    pushAll(res.written, dropped.written);
    pushAll(res.written, await removeInsightEntriesFor(vault, root, input.meetingNote, now, undefined, res.warnings));
    pushAll(res.written, await clearOutcomesOf(vault, root, input.meetingNote, null, res.warnings));
    if (dropped.trashed.length > 0 || dropped.written.length > 0) {
      const agg = await rebuildAggregates(vault, root, now, { notes: others, warnings: live.warnings });
      pushAll(res.written, agg.written);
      res.warnings.push(...agg.warnings.filter((w) => !res.warnings.includes(w)));
    }
    return res;
  }

  const signalNote = signalNoteName(input.meetingNote);
  const data: SignalNoteData = {
    meeting: input.meetingNote,
    project: input.project,
    date: input.meetingDate,
    title: input.title,
    model: config.models.summarize,
    updated: localDateTime(now),
    criteria: v.criteria,
    signals: v.signals,
    ...(input.kindContext ? { meetingKind: input.kindContext.meetingKind } : {}),
  };
  pushAll(res.written, await writeSignalNote(vault, root, data, res.warnings));
  // the scan made above, with this meeting's new note in place of its old one (no second read of every note)
  const agg = await rebuildAggregates(vault, root, now, { notes: [...others, signalNoteAsParsed(root, data)], warnings: live.warnings });
  pushAll(res.written, agg.written);
  res.warnings.push(...agg.warnings.filter((w) => !res.warnings.includes(w)));
  // a comparison held by a pre-review of another project (the meeting was in that project before) is stale now
  pushAll(res.written, await clearOutcomesOf(vault, root, input.meetingNote, input.project, res.warnings));

  // ---- cross-project insights
  const general = v.signals.filter((s) => s.scope === 'general');
  const mineCfg = { enabled: true, myProjects };
  if (isMyProject(mineCfg, input.project) || general.length === 0) {
    pushAll(res.written, await removeInsightEntriesFor(vault, root, input.meetingNote, now, undefined, res.warnings));
  } else {
    for (const p of myProjects) {
      if (cancelled()) {
        res.warnings.push('취소 요청으로 내 프로젝트 적용 분석을 건너뛰었습니다 (리뷰 신호는 저장됨).');
        break;
      }
      try {
        const n = await applyToMyProject(deps, p, input, general, signalNote, res);
        res.insights += n;
      } catch (e) {
        if (!isModelError(e)) throw e;
        res.warnings.push(`‘${p}’에 대한 리뷰 적용 분석 실패: ${e.message}`);
      }
    }
  }

  // ---- compare with a pre-review of this project
  if (!isUnsortedProject(input.project)) {
    if (cancelled()) {
      res.warnings.push('취소 요청으로 사전 리뷰와의 비교를 건너뛰었습니다 (리뷰 신호는 저장됨).');
    } else {
      try {
        await compareWithPreReview(deps, input, v.signals, signalNote, res);
      } catch (e) {
        if (!isModelError(e)) throw e;
        res.warnings.push(`사전 리뷰와 비교하지 못했습니다: ${e.message}`);
      }
    }
  }
  return res;
}

async function applyToMyProject(
  deps: ReviewDeps,
  myProject: string,
  input: ReviewStageInput,
  general: ReviewSignal[],
  signalNote: string,
  res: ReviewStageResult,
): Promise<number> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const ctx = await readProjectContext(vault, root, myProject);
  if (!ctx) {
    res.warnings.push(`내 프로젝트 ‘${myProject}’의 노트가 없어 리뷰 적용 분석을 건너뛰었습니다.`);
    return 0;
  }
  const selected = await selectContext(vault, config, myProject);
  res.calls += 1;
  const reply = await callStructured<InsightsJson>(llm, {
    stage: 'review-insights',
    model: config.models.advise,
    system: buildInsightsSystem(config.outputLanguage, LIMITS.insights, LIMITS.questions),
    messages: [
      {
        role: 'user',
        content: buildInsightsUser({
          myProject,
          myContext: renderContextForPrompt(selected),
          decisions: ctx.decisions.slice(-INSIGHT_DECISIONS).map((d) => `${d.date} ${d.text}`),
          sourceMeeting: input.meetingNote,
          sourceTitle: input.title,
          sourceProject: projectLabel(input.project),
          signals: general,
        }),
      },
    ],
    schemaName: 'review_insights',
    schema: INSIGHTS_SCHEMA,
    maxTokens: 4000,
    timeoutMs: 120000,
  });
  const v = validateInsights(reply.value, new Set(general.map((s) => s.id)));
  res.warnings.push(...v.warnings.map((w) => `‘${myProject}’: ${w}`));
  const entry: InsightEntry | null =
    v.insights.length === 0
      ? null
      : {
          id: insightEntryId(input.meetingNote),
          source: input.meetingNote,
          sourceTitle: input.title,
          sourceProject: input.project,
          date: input.meetingDate,
          signalNote,
          insights: v.insights,
          questions: v.questions,
          model: config.models.advise,
          at: localDateTime(now),
        };
  pushAll(res.written, await setInsightEntry(vault, root, myProject, input.meetingNote, entry, now, res.warnings));
  return v.insights.length;
}

async function compareWithPreReview(
  deps: ReviewDeps,
  input: ReviewStageInput,
  signals: ReviewSignal[],
  signalNote: string,
  res: ReviewStageResult,
): Promise<void> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const pick = pickPreReviewFor(await listPreReviews(vault, root), input.project, input.meetingNote, localDateTime(deps.now()));
  if (pick.reason) res.warnings.push(pick.reason);
  const pre = pick.pre;
  if (!pre) return;
  if (pre.questions.length + pre.risks.length === 0) {
    res.warnings.push(`‘${pre.name}’에 예상 질문이나 위험이 없어 실제 리뷰와 비교하지 않았습니다.`);
    return;
  }
  res.calls += 1;
  const reply = await callStructured<OutcomeJson>(llm, {
    stage: 'review-outcome',
    model: config.models.advise,
    system: buildOutcomeSystem(config.outputLanguage),
    messages: [{ role: 'user', content: buildOutcomeUser({ questions: pre.questions, risks: pre.risks, signals }) }],
    schemaName: 'review_outcome',
    schema: OUTCOME_SCHEMA,
    maxTokens: 3000,
    timeoutMs: 120000,
  });
  const expectedIds = [...pre.questions.map((q) => q.id), ...pre.risks.map((r) => r.id)];
  const v = validateOutcome(reply.value, expectedIds, signals.map((s) => s.id));
  res.warnings.push(...v.warnings);
  const text = await vault.read(pre.path);
  if (text === null) {
    res.warnings.push(`사전 리뷰 노트를 읽지 못해 비교 결과를 붙이지 못했습니다: ${pre.path}`);
    return;
  }
  const content = renderOutcomeBlockContent(
    {
      meeting: input.meetingNote,
      meetingTitle: input.title,
      signalNote,
      at: localDateTime(deps.now()),
      summary: v.summary,
      matched: v.matched,
      missed: v.missed,
      unexpected: v.unexpected,
    },
    pre,
    signals,
  );
  let next: string;
  try {
    next = setOutcomeBlock(text, content, pre.path);
  } catch (e) {
    if (!(e instanceof NoteParseError)) throw e;
    // the user's pre-review note: never rewritten whole; the comparison is simply not attached
    res.warnings.push(`사전 리뷰 노트의 관리 블록이 깨져 비교 결과를 붙이지 못했습니다 (${pre.path}): ${e.message}`);
    return;
  }
  if (next !== text) await writeFile(vault, pre.path, next, res.written, REVIEW_BLOCK.preReview);
}
