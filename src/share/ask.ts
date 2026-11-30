/** Ask a free-form question about one meeting. No vault access; the caller attaches the answer. */
import type { LlmClient } from '../types';
import type { AskResult, AskScope, MeetingDoc, ProjectContext } from '../vault';
import { InvalidInputError, LlmCallError, LlmOutputError, localDateTime } from '../vault';
import type { Transcript } from '../types';
import { buildAskSystem, buildAskUser } from './prompts/ask';

export interface AskInput {
  question: string;
  scope: AskScope;
  meeting: MeetingDoc;
  transcript: Transcript | null;
  projectContext: ProjectContext | null;
  model: string;
  outputLanguage: string;
}

const ASK_MAX_TOKENS = 4000;
const ASK_TIMEOUT_MS = 120000;

export async function askAboutMeeting(llm: LlmClient, input: AskInput, now: Date): Promise<AskResult> {
  const question = input.question.trim();
  if (question === '') throw new InvalidInputError('질문이 비어 있습니다.');
  let text: string;
  try {
    const res = await llm.chat({
      model: input.model,
      messages: [
        { role: 'system', content: buildAskSystem(input.outputLanguage) },
        { role: 'user', content: buildAskUser({ ...input, question }) },
      ],
      maxTokens: ASK_MAX_TOKENS,
      timeoutMs: ASK_TIMEOUT_MS,
    });
    text = res.text;
  } catch (e) {
    throw new LlmCallError('ask', e instanceof Error ? e.message : String(e), e);
  }
  const answer = text.trim();
  if (answer === '') throw new LlmOutputError('ask', ['empty answer'], text);
  return { question, scope: input.scope, model: input.model, answer, createdAt: localDateTime(now) };
}
