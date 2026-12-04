import type { ActionItem, Clarification, CorrectionApplied, Decision, DiscussionTopic, MeetingSummary, SelectedContext, SummarizeResult } from '../vault';
import type { LlmClient, MeetingMeta, Transcript } from '../types';
import { kindByModelName, type MeetingKindDef } from '../kinds/model';
import { LlmCallError, SPEAKER_LABEL_RE, cleanPersonName, guardDueAgainstTask, isIsoDate, normalizeForCompare, normalizeSummary, parseHms } from '../vault';
import { buildSummarizeSystem, buildSummarizeUser, SUMMARY_SCHEMA, SUMMARY_VALIDATION_SCHEMA } from './prompts/summarize';
import { callStructured } from './structured';
import { cleanMeetingTitle } from './meetingTitle';

export interface SummarizeInput {
  transcript: Transcript;
  meta: MeetingMeta;
  context: SelectedContext;
  model: string;
  outputLanguage: string;
  /** User-supplied terms (settings.glossary): the only terms besides attendees/people/project glossary that may normalise a heard term. */
  glossary?: string[];
  /** Meeting kinds the model may choose from (priority order); empty/absent = do not ask. */
  kinds?: readonly MeetingKindDef[];
  /** The vault owner's name (their own title never decides the kind). */
  userName?: string | null;
}

interface RawSummary {
  topics: { title: string; timestamps: string[]; points: { speaker: string | null; text: string; timestamps: string[] }[] }[];
  clarifications: { speaker: string | null; not_this: string; but_this: string; timestamps: string[] }[];
  decisions: { text: string; decided_by: string | null; timestamps: string[] }[];
  action_items: { task: string; owner: string | null; owner_inferred: boolean; due: string | null; timestamps: string[] }[];
  open_questions: string[];
  follow_ups: string[];
  corrections: { heard: string; corrected: string; basis: string }[];
  summary: string[];
  attendees_detected: string[];
  new_people: string[];
  new_project: string | null;
  meeting_title?: string;
  meeting_kind?: string | null;
  meeting_kind_confidence?: string | null;
}

const MAX_SUMMARY_LINES = 10;
/** Tolerance past the end of the audio before a timestamp counts as invalid. */
const TS_SLACK_SEC = 60;

/** Fewer letters/digits than this in the whole transcript means there is nothing to summarise (silence, a stray word). */
export const MIN_SUMMARIZABLE_CHARS = 10;

/** Letters and digits of all utterances. */
export function transcriptChars(t: Transcript): number {
  let n = 0;
  for (const u of t.utterances) n += u.text.replace(/[^\p{L}\p{N}]+/gu, '').length;
  return n;
}

export async function summarizeMeeting(llm: LlmClient, input: SummarizeInput): Promise<SummarizeResult> {
  // No model call: given an empty transcript the model would invent a meeting. Surfaces as a transcript-only note
  // with this message as the reason (the caller records LlmCallError as the summary failure).
  if (transcriptChars(input.transcript) < MIN_SUMMARIZABLE_CHARS) {
    throw new LlmCallError('summarize', '녹음에서 인식된 음성이 없거나 너무 짧아 요약하지 않았습니다. 무음 녹음이 아닌지 확인해 주세요.');
  }
  const res = await callStructured<unknown>(llm, {
    stage: 'summarize',
    model: input.model,
    system: buildSummarizeSystem(input.outputLanguage),
    messages: [{ role: 'user', content: buildSummarizeUser(input) }],
    schemaName: 'meeting_summary',
    schema: SUMMARY_SCHEMA,
    validationSchema: SUMMARY_VALIDATION_SCHEMA,
    maxTokens: 16000,
    timeoutMs: 240000,
  });
  const mapped = mapSummaryJson(res.value, input);
  const kindWarnings: string[] = [];
  const kindGuess = mapKindGuess(res.value as RawSummary, input.kinds ?? [], kindWarnings);
  return {
    kindGuess,
    summary: mapped.summary,
    meetingTitle: cleanMeetingTitle((res.value as RawSummary).meeting_title),
    model: input.model,
    warnings: [...mapped.warnings, ...kindWarnings],
    repaired: res.repaired,
    usage: res.usage,
  };
}

/** The model's kind answer: the list spelling and a clamped confidence, or null (none / not in the list / no list). */
export function mapKindGuess(
  raw: Pick<RawSummary, 'meeting_kind' | 'meeting_kind_confidence'>,
  kinds: readonly MeetingKindDef[],
  warnings: string[],
): SummarizeResult['kindGuess'] {
  if (kinds.length === 0) return null;
  const name = typeof raw.meeting_kind === 'string' ? raw.meeting_kind.trim() : '';
  if (name === '') return null;
  const c = raw.meeting_kind_confidence;
  const confidence = c === 'high' || c === 'medium' || c === 'low' ? c : 'low';
  const found = kindByModelName(kinds, name);
  if (!found) {
    warnings.push(`유형 제안 무시: 목록에 없는 이름 "${name}"`);
    return null;
  }
  return { kind: found.name, confidence };
}

function canonicalName(name: string | null, people: string[]): string | null {
  const t = cleanPersonName(name);
  if (t === null) return null;
  const key = normalizeForCompare(t);
  if (key === '') return t;
  for (const p of people) if (normalizeForCompare(p) === key) return p;
  return t;
}

/** Converts the model's snake_case JSON to a normalized MeetingSummary (pure; see plan 5.13). */
export function mapSummaryJson(json: unknown, input: SummarizeInput): { summary: MeetingSummary; warnings: string[] } {
  const raw = json as RawSummary;
  const warnings: string[] = [];
  const people = input.context.people;
  const durationSec = input.transcript.durationSec;

  const convertTs = (list: string[], where: string): number[] => {
    const out: number[] = [];
    for (const t of list) {
      const sec = parseHms(String(t));
      if (sec === null || (durationSec > 0 && sec > durationSec + TS_SLACK_SEC)) {
        warnings.push(`타임스탬프 무효: ${String(t)} (${where})`);
        continue;
      }
      out.push(sec);
    }
    return out;
  };

  const topics: DiscussionTopic[] = raw.topics.map((t) => ({
    title: t.title,
    timestamps: convertTs(t.timestamps, `주제 ${t.title}`),
    points: t.points.map((p) => ({
      speaker: canonicalName(p.speaker, people),
      text: p.text,
      timestamps: convertTs(p.timestamps, `주제 ${t.title}`),
    })),
  }));

  const clarifications: Clarification[] = raw.clarifications.map((c) => {
    const timestamps = convertTs(c.timestamps, `해석 주의 ${c.but_this}`);
    if (timestamps.length === 0) warnings.push(`근거 타임스탬프 없음: 해석 주의 "${c.but_this}"`);
    return { speaker: canonicalName(c.speaker, people), notThis: c.not_this, butThis: c.but_this, timestamps };
  });

  const decisions: Decision[] = raw.decisions.map((d) => {
    const timestamps = convertTs(d.timestamps, `결정 ${d.text}`);
    if (timestamps.length === 0) warnings.push(`근거 타임스탬프 없음: 결정 "${d.text}"`);
    return { text: d.text, decidedBy: canonicalName(d.decided_by, people), timestamps };
  });

  const actionItems: ActionItem[] = raw.action_items.map((a) => {
    const rawDue = a.due !== null && isIsoDate(a.due.trim()) ? a.due.trim() : null;
    const guarded = guardDueAgainstTask(a.task, rawDue);
    if (guarded.warning !== null) warnings.push(guarded.warning);
    return {
      id: 'tmp',
      task: a.task,
      owner: canonicalName(a.owner, people),
      ownerInferred: a.owner_inferred,
      due: guarded.due,
      done: false,
      doneDate: null,
      timestamps: convertTs(a.timestamps, `액션 ${a.task}`),
      sourceNote: null,
      resolvedIn: null,
      history: [],
    };
  });

  const corrections: CorrectionApplied[] = raw.corrections.map((c) => ({
    heard: c.heard,
    corrected: c.corrected,
    basis: c.basis,
  }));

  const draft: MeetingSummary = {
    summary: [...raw.summary],
    clarifications,
    decisions,
    actionItems,
    topics,
    openQuestions: [...raw.open_questions],
    followUps: [...raw.follow_ups],
    corrections,
    attendeesDetected: raw.attendees_detected.map((n) => canonicalName(n, people) ?? '').filter((n) => n !== ''),
    newPeople: [],
    newProject: raw.new_project,
  };

  const summary = normalizeSummary(draft);

  if (summary.summary.length > MAX_SUMMARY_LINES) {
    warnings.push(`요약이 ${summary.summary.length}줄이라 앞의 ${MAX_SUMMARY_LINES}줄만 사용`);
    summary.summary = summary.summary.slice(0, MAX_SUMMARY_LINES);
  }

  // Provisional ids by final position (after normalisation dropped empty items).
  summary.actionItems = summary.actionItems.map((a, i) => ({ ...a, id: `tmp-${i + 1}` }));

  // newPeople is computed by code; the model list only decides the order.
  const isReal = (n: string): boolean => n.trim() !== '' && !SPEAKER_LABEL_RE.test(n.trim());
  const known = new Set(people.map((p) => normalizeForCompare(p)));
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (name: string | null): void => {
    if (name === null) return;
    const n = canonicalName(name, people);
    if (n === null || !isReal(n)) return;
    const key = normalizeForCompare(n);
    if (known.has(key) || seen.has(key)) return;
    seen.add(key);
    candidates.push(n);
  };
  const pool: string[] = [
    ...summary.attendeesDetected,
    ...summary.actionItems.map((a) => a.owner ?? ''),
    ...input.meta.attendees,
  ].filter((n) => n.trim() !== '');
  const poolKeys = new Set(pool.map((n) => normalizeForCompare(canonicalName(n, people) ?? n)));
  for (const n of raw.new_people) {
    const c = canonicalName(n, people);
    if (c !== null && poolKeys.has(normalizeForCompare(c))) addCandidate(c);
  }
  for (const n of pool) addCandidate(n);
  summary.attendeesDetected = summary.attendeesDetected.filter(isReal);
  summary.newPeople = candidates;

  // newProject: only when it is not an existing project.
  if (summary.newProject !== null) {
    const key = normalizeForCompare(summary.newProject);
    const exists = input.context.projects.some((p) => normalizeForCompare(p) === key);
    if (key === '' || exists) summary.newProject = null;
  }

  return { summary, warnings };
}
