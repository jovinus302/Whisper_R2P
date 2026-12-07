/** On-demand pre-review of one project: inputs assembled within the prompt budget, one model call, one new note. */
import type { DecisionLogEntry, SelectedContext } from '../vault';
import { InvalidInputError, localDate, localDateTime, normalizeRoot, preReviewNoteName, preReviewNotePath } from '../vault';
import { callStructured } from '../llm/structured';
import { renderContextForPrompt } from '../llm/promptContext';
import { fitContextToBudget, selectContext } from '../context/select';
import { readProjectContext } from '../context/projectStore';
import { aggregateCriteria, type CriterionStat, type SignalRef } from './aggregate';
import { LIMITS, projectLabel, sameProject, type PreReviewData } from './model';
import { renderPreReviewNote } from './notes';
import { PRE_REVIEW_SCHEMA, buildPreReviewSystem, renderSignalForPrompt } from './prompts';
import { ensureIntelligence, liveSignalNotes, serialReviewOp } from './store';
import type { ReviewDeps } from './stage';
import { validatePreReview, type PreReviewJson } from './validate';

export interface PreReviewPromptInput {
  project: string;
  context: SelectedContext;
  /** Oldest first (as in the project note). */
  decisions: DecisionLogEntry[];
  /** Most used first. */
  criteria: CriterionStat[];
  /** Newest first: every signal of this project, general signals of the others. */
  signals: SignalRef[];
}

/** Signals gathered before the budget is applied. */
export const PRE_REVIEW_MAX_SIGNALS = 60;
const MIN_SIGNALS = 10;
const TRIM_DECISIONS = 8;
const TRIM_CRITERIA = 25;
const MIN_CRITERIA = 5;

function attr(v: string): string {
  return v.split('"').join("'");
}

function block(tag: string, body: string): string {
  const t = body.trim();
  return `<${tag}>\n${t === '' ? '(없음)' : t}\n</${tag}>`;
}

export function renderPreReviewUser(i: PreReviewPromptInput): string {
  const criteria = i.criteria
    .map((c) => `- ${c.name} (신호 ${c.signals}개, 회의 ${c.meetings.length}개)${c.definition !== '' ? `: ${c.definition}` : ''}`)
    .join('\n');
  const signals = i.signals.map((r) => `${renderSignalForPrompt(r.signal)} [${r.date} ${projectLabel(r.project)}]`).join('\n');
  return [
    `<project name="${attr(i.project)}">`,
    renderContextForPrompt(i.context),
    block('decisions', i.decisions.map((d) => `- ${d.date} ${d.text}`).join('\n')),
    '</project>',
    block('criteria', criteria),
    block('recent_signals', signals),
  ].join('\n');
}

/** Pure. Trims the inputs step by step until the user message fits `budget` chars. */
export function fitPreReviewInput(input: PreReviewPromptInput, budget: number): { input: PreReviewPromptInput; trimmed: string[] } {
  const c: PreReviewPromptInput = {
    ...input,
    decisions: [...input.decisions],
    criteria: [...input.criteria],
    signals: [...input.signals],
  };
  const trimmed: string[] = [];
  const size = (): number => renderPreReviewUser(c).length;
  const n0 = c.signals.length;
  while (size() > budget && c.signals.length > MIN_SIGNALS) c.signals.pop();
  if (c.signals.length < n0) trimmed.push(`예산 초과로 오래된 리뷰 신호 ${n0 - c.signals.length}개 제외`);
  if (size() > budget && c.decisions.length > TRIM_DECISIONS) {
    trimmed.push(`예산 초과로 결정을 최근 ${TRIM_DECISIONS}개만 포함`);
    c.decisions = c.decisions.slice(-TRIM_DECISIONS);
  }
  if (size() > budget && c.criteria.length > TRIM_CRITERIA) {
    trimmed.push(`예산 초과로 평가 기준을 상위 ${TRIM_CRITERIA}개만 포함`);
    c.criteria = c.criteria.slice(0, TRIM_CRITERIA);
  }
  const total = size();
  if (total > budget) {
    const ctxChars = renderContextForPrompt(c.context).length;
    c.context = fitContextToBudget(c.context, Math.max(0, budget - (total - ctxChars)));
    trimmed.push(...c.context.trimmed.filter((t) => !input.context.trimmed.includes(t)));
  }
  const n1 = c.signals.length;
  while (size() > budget && c.signals.length > 0) c.signals.pop();
  if (c.signals.length < n1) trimmed.push(`예산 초과로 리뷰 신호 ${n1 - c.signals.length}개 더 제외`);
  const k = c.criteria.length;
  while (size() > budget && c.criteria.length > MIN_CRITERIA) c.criteria.pop();
  if (c.criteria.length < k) trimmed.push(`예산 초과로 평가 기준을 ${c.criteria.length}개로 줄임`);
  return { input: c, trimmed };
}

/** Assembles the full (untrimmed) input from the vault. */
export async function assemblePreReviewInput(
  deps: ReviewDeps,
  project: string,
): Promise<{ input: PreReviewPromptInput; warnings: string[]; seen: string[] }> {
  const { vault, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const ctx = await readProjectContext(vault, root, project);
  if (!ctx) throw new InvalidInputError(`프로젝트 ‘${project}’의 노트를 찾지 못했습니다.`);
  const context = await selectContext(vault, config, project);
  const live = await liveSignalNotes(vault, root);
  const criteria = aggregateCriteria(live.notes);
  const refs: SignalRef[] = [];
  for (const n of live.notes) {
    const own = sameProject(n.project, project);
    for (const signal of n.signals) {
      if (!own && signal.scope !== 'general') continue;
      refs.push({ note: n.name, meeting: n.meeting, title: n.title, project: n.project, date: n.date, signal });
    }
  }
  refs.sort((a, b) => (a.meeting < b.meeting ? 1 : a.meeting > b.meeting ? -1 : 0));
  return {
    input: { project, context, decisions: ctx.decisions, criteria, signals: refs.slice(0, PRE_REVIEW_MAX_SIGNALS) },
    warnings: live.warnings,
    seen: live.notes.map((n) => n.meeting).sort(),
  };
}

export interface PreReviewResult {
  path: string;
  name: string;
  data: PreReviewData;
  written: string[];
  warnings: string[];
}

/** Makes a pre-review note of `project` (serialised with the other review writes). Throws on model failure. */
export function makePreReview(deps: ReviewDeps, project: string): Promise<PreReviewResult> {
  return serialReviewOp(() => makePreReviewNow(deps, project));
}

async function makePreReviewNow(deps: ReviewDeps, project: string): Promise<PreReviewResult> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const written = await ensureIntelligence(vault, root);
  const assembled = await assemblePreReviewInput(deps, project);
  const fitted = fitPreReviewInput(assembled.input, config.maxPromptChars);
  const warnings = [...fitted.trimmed];
  if (fitted.input.criteria.length === 0) warnings.push('아직 쌓인 평가 기준이 없어 프로젝트 내용만으로 점검했습니다.');
  const reply = await callStructured<PreReviewJson>(llm, {
    stage: 'pre-review',
    model: config.models.advise,
    system: buildPreReviewSystem(config.outputLanguage, { risks: LIMITS.risks, questions: LIMITS.preReviewQuestions, prep: LIMITS.preparation }),
    messages: [{ role: 'user', content: renderPreReviewUser(fitted.input) }],
    schemaName: 'pre_review',
    schema: PRE_REVIEW_SCHEMA,
    maxTokens: 6000,
    timeoutMs: 180000,
  });
  const v = validatePreReview(
    reply.value,
    fitted.input.criteria.map((c) => ({ name: c.name, definition: c.definition })),
  );
  warnings.push(...v.warnings);
  const data: PreReviewData = {
    project,
    created: localDateTime(now),
    model: config.models.advise,
    overview: v.overview,
    assessments: v.assessments,
    risks: v.risks,
    questions: v.questions,
    preparation: v.preparation,
    seen: assembled.seen,
  };
  const date = localDate(now);
  let k = 1;
  let name = preReviewNoteName(project, date, k);
  while (await vault.exists(preReviewNotePath(root, name))) name = preReviewNoteName(project, date, ++k);
  const path = preReviewNotePath(root, name);
  await vault.mkdirp(path.slice(0, path.lastIndexOf('/')));
  await vault.write(path, renderPreReviewNote(data, date));
  written.push(path);
  return { path, name, data, written, warnings };
}
