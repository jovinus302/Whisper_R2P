/**
 * LLM advice on a pasted/asked answer. No vault access: advice is data until the user approves changes
 * and applyApprovedChanges writes them.
 */
import type { ChatMessage, LlmClient } from '../types';
import type { Advice, AdviseInput, AdviceTurn } from '../vault';
import { InvalidInputError, compactDateTime, localDateTime } from '../vault';
import { callStructured } from '../llm';
import { ADVICE_SCHEMA, buildAdviseSystem, buildAdviseUser, buildRevisionUser } from './prompts/advise';
import { describeDroppedChange, mapAdviceChanges, type AdviceChangeJson } from './changes';

interface AdviceJson {
  advice: string;
  changes: AdviceChangeJson[];
}

const ADVISE_MAX_TOKENS = 6000;
const ADVISE_TIMEOUT_MS = 120000;

function requireAnalysis(input: AdviseInput): void {
  if (!input.meeting.analyses.some((a) => a.id === input.analysis.id)) {
    throw new InvalidInputError(`분석 ${input.analysis.id} 이(가) 회의 노트에 없습니다. 먼저 붙여넣은 내용을 저장하세요.`);
  }
}

/** The prose plus, when the validator rejected proposals, one line per rejection with its exact reason. */
export function proseWithRejections(prose: string, dropped: Advice['dropped']): string {
  const body = prose.trim();
  if (dropped.length === 0) return body;
  const lines = dropped.map((d) => `- ${describeDroppedChange(d)}`);
  const head = `검증을 통과하지 못해 제외한 제안 ${dropped.length}건:`;
  return [body, '', head, ...lines].join('\n');
}

async function runAdvice(
  llm: LlmClient,
  input: AdviseInput,
  messages: ChatMessage[],
  revision: number,
): Promise<{ json: AdviceJson; rawText: string; changes: Advice['changes']; dropped: Advice['dropped'] }> {
  const res = await callStructured<AdviceJson>(llm, {
    stage: 'advise',
    model: input.model,
    system: buildAdviseSystem(input.outputLanguage),
    messages,
    schemaName: 'advice',
    schema: ADVICE_SCHEMA,
    maxTokens: ADVISE_MAX_TOKENS,
    timeoutMs: ADVISE_TIMEOUT_MS,
  });
  const mapped = mapAdviceChanges(res.value.changes, {
    revision,
    analysisId: input.analysis.id,
    project: input.project,
    transcript: input.transcript,
    canonical: input.meeting.canonical,
  });
  return { json: res.value, rawText: res.rawText, changes: mapped.changes, dropped: mapped.dropped };
}

export async function adviseOnAnswer(llm: LlmClient, input: AdviseInput, now: Date): Promise<Advice> {
  requireAnalysis(input);
  const r = await runAdvice(llm, input, [{ role: 'user', content: buildAdviseUser(input) }], 0);
  return {
    id: `adv-${compactDateTime(now)}`,
    revision: 0,
    meetingPath: input.meeting.path,
    meetingNote: input.meeting.name,
    analysisId: input.analysis.id,
    project: input.project ? input.project.project : null,
    model: input.model,
    createdAt: localDateTime(now),
    prose: proseWithRejections(r.json.advice, r.dropped),
    changes: r.changes,
    dropped: r.dropped,
    conversation: [{ role: 'assistant', content: r.rawText }],
  };
}

export async function reviseAdvice(
  llm: LlmClient,
  previous: Advice,
  instruction: string,
  input: AdviseInput,
  now: Date,
): Promise<Advice> {
  requireAnalysis(input);
  if (instruction.trim() === '') throw new InvalidInputError('수정 지시가 비어 있습니다.');
  const revision = previous.revision + 1;
  const userTurn: AdviceTurn = { role: 'user', content: buildRevisionUser(instruction) };
  const messages: ChatMessage[] = [
    { role: 'user', content: buildAdviseUser(input) },
    ...previous.conversation.map((t): ChatMessage => ({ role: t.role, content: t.content })),
    { role: userTurn.role, content: userTurn.content },
  ];
  const r = await runAdvice(llm, input, messages, revision);
  return {
    ...previous,
    revision,
    model: input.model,
    prose: proseWithRejections(r.json.advice, r.dropped),
    changes: r.changes,
    dropped: r.dropped,
    conversation: [...previous.conversation, userTurn, { role: 'assistant', content: r.rawText }],
  };
}
