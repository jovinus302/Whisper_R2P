import type { AppDeps } from '../app';
import { callStructured } from '../llm';
import { InvalidInputError } from '../vault';
import { ASSISTANT_SCHEMA, ASSISTANT_SCHEMA_NAME, type RawAssistantReply } from './actions';
import { buildAssistantSystem, buildAssistantUser, type AssistantTurn } from './prompt';
import { LIMITS, buildSnapshot, type AssistantSnapshot } from './snapshot';
import { validateReply, type ValidatedReply } from './validate';

export const ASSISTANT_MAX_TOKENS = 3000;
export const ASSISTANT_TIMEOUT_MS = 90_000;

export interface AssistantProposal {
  instruction: string;
  snapshot: AssistantSnapshot;
  result: ValidatedReply;
  model: string;
  repaired: boolean;
  createdAt: number;
}

/** One model call (plus at most one repair round); every proposed action is re-validated in code before it is shown. */
export async function proposeAssistantActions(
  deps: AppDeps,
  o: { meetingPath: string | null; instruction: string; history: AssistantTurn[] },
): Promise<AssistantProposal> {
  const instruction = o.instruction.trim();
  if (instruction === '') throw new InvalidInputError('무엇을 할지 적어 주세요.');
  if (instruction.length > LIMITS.instruction) throw new InvalidInputError('지시는 1000자까지입니다.');

  const snapshot = await buildSnapshot(deps, o.meetingPath !== null ? { meetingPath: o.meetingPath } : null);
  const history = o.history.slice(-LIMITS.historyTurns);
  const model = deps.settings.llm.adviseModel;
  const res = await callStructured<RawAssistantReply>(deps.llm, {
    stage: 'assistant',
    model,
    system: buildAssistantSystem(snapshot.scope),
    messages: [{ role: 'user', content: buildAssistantUser(snapshot, history, instruction) }],
    schemaName: ASSISTANT_SCHEMA_NAME,
    schema: ASSISTANT_SCHEMA,
    maxTokens: ASSISTANT_MAX_TOKENS,
    timeoutMs: ASSISTANT_TIMEOUT_MS,
  });
  const result = validateReply(res.value, snapshot, [instruction, ...history.map((h) => h.instruction)]);
  return { instruction, snapshot, result, model, repaired: res.repaired, createdAt: deps.now().getTime() };
}
