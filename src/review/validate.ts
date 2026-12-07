/**
 * Validation of every Review Intelligence model reply before anything is written: ids must exist, enum values are
 * re-checked, texts are capped, criterion names are mapped onto known ones, quotes are checked against the sources.
 * Invalid items are dropped with a warning; nothing here throws.
 */
import type { Transcript } from '../types';
import { SPEAKER_LABEL_RE, normalizeForCompare, parseHms, textSimilarity } from '../vault';
import { verifyQuote } from '../share/changes';
import {
  IMPORTANCES,
  LIMITS,
  RATINGS,
  SIGNAL_KINDS,
  SIGNAL_SCOPES,
  SPEAKER_ROLES,
  clip,
  cleanCriterionName,
  criterionKey,
  isGenericSpeaker,
  signalId,
  type CriterionDef,
  type Importance,
  type Insight,
  type OutcomeMatch,
  type PreReviewAssessment,
  type PreReviewQuestion,
  type PreReviewRisk,
  type Rating,
  type ReviewSignal,
  type SignalKind,
  type SignalScope,
  type SpeakerRole,
} from './model';

/** A new name this close to a known one is treated as the known criterion (near-duplicate). */
export const CRITERION_SIMILARITY = 0.8;

const isOneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

// ---------------------------------------------------------------- extraction

export interface ExtractJson {
  speakers: { label: string; role: string }[];
  signals: {
    speaker: string | null;
    kind: string;
    statement: string;
    criterion: string;
    scope: string;
    quote: string | null;
    timestamp: string | null;
  }[];
  new_criteria: { name: string; definition: string }[];
}

export interface ExtractContext {
  meetingNote: string;
  transcript: Transcript | null;
  summaryText: string;
  knownCriteria: CriterionDef[];
}

export interface ValidatedExtraction {
  signals: ReviewSignal[];
  /** Definitions for every criterion the signals use (known definition, or the new one). */
  criteria: CriterionDef[];
  warnings: string[];
}

/** Maps a raw criterion name onto a known one (exact key, then near-duplicate), else returns it cleaned. */
export function resolveCriterion(raw: string, known: CriterionDef[]): { name: string; known: CriterionDef | null } {
  const name = cleanCriterionName(raw);
  if (name === '') return { name: '', known: null };
  const key = criterionKey(name);
  const exact = known.find((c) => criterionKey(c.name) === key);
  if (exact) return { name: exact.name, known: exact };
  let best: CriterionDef | null = null;
  let bestScore = 0;
  for (const c of known) {
    const s = textSimilarity(c.name, name);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  if (best && bestScore >= CRITERION_SIMILARITY) return { name: best.name, known: best };
  return { name, known: null };
}

function quoteInSummary(quote: string, summaryText: string): boolean {
  const q = normalizeForCompare(quote);
  return q !== '' && normalizeForCompare(summaryText).includes(q);
}

/** Start of the first utterance containing the quote (normalised), or null. */
function utteranceStart(quote: string, t: Transcript | null): number | null {
  if (!t) return null;
  const q = normalizeForCompare(quote.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/g, ' ').split(/…|\.{3,}/)[0] ?? '');
  if (q === '') return null;
  for (const u of t.utterances) if (normalizeForCompare(u.text).includes(q)) return u.startSec;
  return null;
}

export function validateExtraction(j: ExtractJson, ctx: ExtractContext): ValidatedExtraction {
  const warnings: string[] = [];
  const t = ctx.transcript;
  // Only labels the transcript really has. Placeholders like '(화자 미상)' are not a speaker; '화자3' is (it can be
  // named later). Without labels (undiarized transcript) no signal gets a speaker: the model's guess, often a role
  // word like '리뷰어' or '팀장', would otherwise become one reviewer across meetings.
  const labels = new Set<string>();
  if (t) {
    for (const u of t.utterances) {
      const l = (u.speaker ?? '').trim();
      if (l !== '' && (SPEAKER_LABEL_RE.test(l) || !isGenericSpeaker(l))) labels.add(l);
    }
  }
  const labelByKey = new Map([...labels].map((l) => [normalizeForCompare(l), l]));
  const resolveSpeaker = (raw: string | null): string | null => {
    const s = (raw ?? '').trim();
    if (s === '' || labels.size === 0) return null;
    if (labels.has(s)) return s;
    return labelByKey.get(normalizeForCompare(s)) ?? null;
  };

  const roles = new Map<string, SpeakerRole>();
  for (const sp of j.speakers) {
    const label = resolveSpeaker(sp.label);
    if (label === null) continue;
    if (!isOneOf(sp.role, SPEAKER_ROLES)) continue;
    if (!roles.has(label)) roles.set(label, sp.role);
  }

  const newDefs = new Map<string, string>();
  for (const c of j.new_criteria) {
    const name = cleanCriterionName(c.name);
    if (name === '') continue;
    newDefs.set(criterionKey(name), clip(c.definition, LIMITS.definition));
  }

  const signals: ReviewSignal[] = [];
  const used = new Map<string, CriterionDef>();
  const seen = new Set<string>();
  let unknownSpeakers = 0;
  let unverified = 0;
  let dropped = 0;
  for (const raw of j.signals) {
    if (signals.length >= LIMITS.signals) {
      warnings.push(`리뷰 신호가 너무 많아 처음 ${LIMITS.signals}개만 남겼습니다`);
      break;
    }
    const statement = clip(raw.statement, LIMITS.statement);
    if (statement === '' || !isOneOf(raw.kind, SIGNAL_KINDS) || !isOneOf(raw.scope, SIGNAL_SCOPES)) {
      dropped++;
      continue;
    }
    const key = normalizeForCompare(statement);
    if (seen.has(key)) continue;
    const crit = resolveCriterion(raw.criterion, ctx.knownCriteria);
    if (crit.name === '') {
      dropped++;
      continue;
    }
    seen.add(key);
    const speaker = resolveSpeaker(raw.speaker);
    if (speaker === null && (raw.speaker ?? '').trim() !== '') unknownSpeakers++;
    const role: SpeakerRole = speaker !== null ? (roles.get(speaker) ?? 'unknown') : 'unknown';

    const quote: string | null = raw.quote !== null && raw.quote.trim() !== '' ? clip(raw.quote, LIMITS.quote) : null;
    let verified = false;
    let timestamp: number | null = null;
    if (quote !== null) {
      const inTranscript = verifyQuote(quote, t);
      verified = inTranscript || quoteInSummary(quote, ctx.summaryText);
      if (inTranscript) timestamp = utteranceStart(quote, t);
      if (!verified) unverified++;
    }
    if (timestamp === null && verified && raw.timestamp !== null) {
      const sec = parseHms(raw.timestamp.trim());
      const max = t ? t.durationSec + 60 : Infinity;
      if (sec !== null && sec >= 0 && sec <= max) timestamp = sec;
    }

    const ck = criterionKey(crit.name);
    if (!used.has(ck)) {
      used.set(ck, { name: crit.name, definition: crit.known ? crit.known.definition : (newDefs.get(ck) ?? '') });
    }
    signals.push({
      id: signalId(ctx.meetingNote, signals.length + 1),
      speaker,
      role,
      kind: raw.kind as SignalKind,
      statement,
      criterion: crit.name,
      scope: raw.scope as SignalScope,
      quote,
      timestamp,
      verified,
    });
  }
  if (dropped > 0) warnings.push(`형식이 맞지 않는 리뷰 신호 ${dropped}개를 버렸습니다`);
  if (unknownSpeakers > 0) warnings.push(`전사에 없는 화자를 가리킨 리뷰 신호 ${unknownSpeakers}개는 화자를 비워 두었습니다`);
  if (unverified > 0) warnings.push(`리뷰 신호 인용 ${unverified}개는 전사·요약에서 찾지 못해 '확인 못 함'으로 표시했습니다`);
  return { signals, criteria: [...used.values()], warnings };
}

// ---------------------------------------------------------------- insights

export interface InsightsJson {
  insights: {
    importance: string;
    title: string;
    signal_ids: string[];
    other_review: string;
    why_applies: string;
    recommended_response: string;
  }[];
  expected_questions: string[];
}

export function validateInsights(j: InsightsJson, signalIds: Set<string>): { insights: Insight[]; questions: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const insights: Insight[] = [];
  let dropped = 0;
  for (const raw of j.insights) {
    if (insights.length >= LIMITS.insights) break;
    const ids = raw.signal_ids.map((x) => x.trim()).filter((x, i, a) => signalIds.has(x) && a.indexOf(x) === i);
    const title = clip(raw.title, LIMITS.insightTitle);
    if (ids.length === 0 || title === '' || !isOneOf(raw.importance, IMPORTANCES)) {
      dropped++;
      continue;
    }
    insights.push({
      importance: raw.importance as Importance,
      title,
      signalIds: ids,
      otherReview: clip(raw.other_review, LIMITS.insightText),
      whyApplies: clip(raw.why_applies, LIMITS.insightText),
      response: clip(raw.recommended_response, LIMITS.insightText),
    });
  }
  if (dropped > 0) warnings.push(`근거 신호가 없거나 형식이 맞지 않는 적용 제안 ${dropped}개를 버렸습니다`);
  const questions = insights.length === 0 ? [] : dedupeTexts(j.expected_questions, LIMITS.questions, LIMITS.insightText);
  return { insights, questions, warnings };
}

function dedupeTexts(list: string[], max: number, maxChars: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const t = clip(raw, maxChars);
    const k = normalizeForCompare(t);
    if (k === '' || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

// ---------------------------------------------------------------- outcome

export interface OutcomeJson {
  matched: { expected_id: string; signal_ids: string[]; note: string }[];
  summary: string;
}

export function validateOutcome(
  j: OutcomeJson,
  expectedIds: string[],
  signalIds: string[],
): { matched: OutcomeMatch[]; missed: string[]; unexpected: string[]; summary: string; warnings: string[] } {
  const exp = new Set(expectedIds);
  const sig = new Set(signalIds);
  const matched: OutcomeMatch[] = [];
  let dropped = 0;
  for (const m of j.matched) {
    const id = m.expected_id.trim();
    const ids = m.signal_ids.map((x) => x.trim()).filter((x, i, a) => sig.has(x) && a.indexOf(x) === i);
    if (!exp.has(id) || ids.length === 0 || matched.some((x) => x.expectedId === id)) {
      dropped++;
      continue;
    }
    matched.push({ expectedId: id, signalIds: ids, note: clip(m.note, LIMITS.insightText) });
  }
  const hit = new Set(matched.map((m) => m.expectedId));
  const usedSignals = new Set(matched.flatMap((m) => m.signalIds));
  return {
    matched,
    missed: expectedIds.filter((id) => !hit.has(id)),
    unexpected: signalIds.filter((id) => !usedSignals.has(id)),
    summary: clip(j.summary, LIMITS.insightText),
    warnings: dropped > 0 ? [`없는 항목을 가리킨 비교 결과 ${dropped}개를 버렸습니다`] : [],
  };
}

// ---------------------------------------------------------------- pre-review

export interface PreReviewJson {
  overview: string;
  assessments: { criterion: string; rating: string; reason: string }[];
  risks: { text: string; criterion: string | null }[];
  expected_questions: { question: string; criterion: string | null; why: string }[];
  preparation: string[];
}

export function validatePreReview(
  j: PreReviewJson,
  criteria: CriterionDef[],
): {
  overview: string;
  assessments: PreReviewAssessment[];
  risks: PreReviewRisk[];
  questions: PreReviewQuestion[];
  preparation: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const known = (raw: string | null): string | null => {
    if (raw === null || raw.trim() === '') return null;
    const key = criterionKey(cleanCriterionName(raw));
    return criteria.find((c) => criterionKey(c.name) === key)?.name ?? null;
  };
  const assessments: PreReviewAssessment[] = [];
  let unknownCriteria = 0;
  for (const a of j.assessments) {
    if (assessments.length >= LIMITS.assessments) break;
    const name = known(a.criterion);
    if (name === null || !isOneOf(a.rating, RATINGS) || assessments.some((x) => x.criterion === name)) {
      unknownCriteria++;
      continue;
    }
    assessments.push({ criterion: name, rating: a.rating as Rating, reason: clip(a.reason, LIMITS.preReviewText) });
  }
  if (unknownCriteria > 0) warnings.push(`목록에 없는 기준이거나 중복된 평가 ${unknownCriteria}개를 버렸습니다`);
  const risks: PreReviewRisk[] = [];
  for (const r of j.risks) {
    const text = clip(r.text, LIMITS.preReviewText);
    if (text === '' || risks.some((x) => normalizeForCompare(x.text) === normalizeForCompare(text))) continue;
    risks.push({ id: `r${risks.length + 1}`, text, criterion: known(r.criterion) });
    if (risks.length >= LIMITS.risks) break;
  }
  const questions: PreReviewQuestion[] = [];
  for (const q of j.expected_questions) {
    const question = clip(q.question, LIMITS.preReviewText);
    if (question === '' || questions.some((x) => normalizeForCompare(x.question) === normalizeForCompare(question))) continue;
    questions.push({ id: `q${questions.length + 1}`, question, criterion: known(q.criterion), why: clip(q.why, LIMITS.preReviewText) });
    if (questions.length >= LIMITS.preReviewQuestions) break;
  }
  return {
    overview: clip(j.overview, LIMITS.preReviewText * 2),
    assessments,
    risks,
    questions,
    preparation: dedupeTexts(j.preparation, LIMITS.preparation, LIMITS.preReviewText),
    warnings,
  };
}
