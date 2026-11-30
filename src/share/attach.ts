/**
 * Files an external (pasted) or in-plugin answer as an additional analysis of a meeting.
 * Inert by design: imports only from '../vault' and only calls appendAnalysis.
 */
import type { VaultAdapter } from '../types';
import type { AnalysisOrigin, AttachResult } from '../vault';
import { InvalidInputError, appendAnalysis, localDateTime, normalizeText } from '../vault';

export interface AttachInput {
  meetingPath: string;
  text: string;
  origin: AnalysisOrigin;
  question: string | null;
  model: string | null;
  now: Date;
}

export async function attachExternalAnswer(vault: VaultAdapter, input: AttachInput): Promise<AttachResult> {
  const text = normalizeText(input.text);
  if (text.trim() === '') throw new InvalidInputError('붙여넣은 내용이 비어 있습니다.');
  return appendAnalysis(vault, input.meetingPath, {
    origin: input.origin,
    question: input.question,
    date: localDateTime(input.now),
    model: input.model,
    text,
  });
}
