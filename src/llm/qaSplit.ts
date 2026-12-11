import type { LlmClient } from '../types';
import { QA_SPLIT_SCHEMA, QA_SPLIT_SYSTEM, buildQaSplitUser, type QaModelItem } from './prompts/qaSplit';
import { callStructured } from './structured';

export interface QaModelSplit {
  at: number;
  who: string;
  confidence: 'high' | 'medium' | 'low';
}
export interface QaModelBlock {
  id: string;
  splits: QaModelSplit[];
  reason: string;
}

/**
 * Asks the light model which candidate blocks really merge two voices. One call for `items`; null on any error
 * (never throws). Only stand-in tokens (S0, S1 …) are sent, no speaker names.
 */
export async function confirmQaSplits(llm: LlmClient, input: { model: string; items: readonly QaModelItem[] }): Promise<Map<string, QaModelBlock> | null> {
  try {
    if (input.items.length === 0) return new Map();
    const res = await callStructured<{ blocks: QaModelBlock[] }>(llm, {
      stage: 'qa-split',
      model: input.model,
      system: QA_SPLIT_SYSTEM,
      messages: [{ role: 'user', content: buildQaSplitUser(input.items) }],
      schemaName: 'qa_split',
      schema: QA_SPLIT_SCHEMA,
      maxTokens: 1200,
      timeoutMs: 60000,
    });
    const out = new Map<string, QaModelBlock>();
    for (const b of res.value.blocks) out.set(b.id, b);
    return out;
  } catch {
    return null;
  }
}
