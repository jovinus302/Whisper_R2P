/** Combines the rule result, the model's guess and the existing note into one write decision for the meeting kind. */
import type { KindDecision } from '../vault/model';
import { normalizeForCompare } from '../vault/markdown';
import { KIND_UNSET, kindByModelName, kindByName, type MeetingKindDef } from './model';

export const KIND_AUTO_MIN_CONFIDENCE = 'medium' as const;

type Confidence = 'high' | 'medium' | 'low';
const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

export function meetsKindConfidence(c: Confidence | null): boolean {
  return c !== null && RANK[c] >= RANK[KIND_AUTO_MIN_CONFIDENCE];
}

export function decideMeetingKind(args: {
  kinds: readonly MeetingKindDef[];
  /** Reprocess: the note's frontmatter. */
  existing: { kind: string | null; auto: boolean } | null;
  /** MeetingMeta.kind (picked by the user at upload). */
  requested: string | null;
  rule: KindDecision;
  llm: { kind: string; confidence: Confidence } | null;
}): { write: { name: string; auto: boolean } | null; decision: KindDecision } {
  const { kinds, existing, requested, rule, llm } = args;
  const ex = existing?.kind ?? null;
  if (ex !== null && ex !== '' && !existing?.auto) {
    return {
      write: null,
      decision: { kind: ex, method: 'kept', confidence: null, reason: '직접 지정한 값 유지', matchedBy: null },
    };
  }
  const req = requested?.trim() ?? '';
  if (req !== '') {
    const found = kindByName(kinds, req);
    const name = found ? found.name : normalizeForCompare(req) === normalizeForCompare(KIND_UNSET) ? KIND_UNSET : req;
    return {
      write: { name, auto: false },
      decision: { kind: name, method: 'manual', confidence: null, reason: '직접 지정', matchedBy: null },
    };
  }
  if (rule.kind !== null) {
    return { write: { name: rule.kind, auto: true }, decision: rule };
  }
  let dropped = '';
  if (llm) {
    const found = kindByModelName(kinds, llm.kind);
    if (found && meetsKindConfidence(llm.confidence)) {
      return {
        write: { name: found.name, auto: true },
        decision: { kind: found.name, method: 'llm', confidence: llm.confidence, reason: 'AI 판단', matchedBy: null },
      };
    }
    dropped = found ? ' (AI 제안은 확신이 낮아 쓰지 않음)' : ' (AI 제안이 목록에 없어 쓰지 않음)';
  }
  return {
    write: null,
    decision: { kind: ex && ex !== '' ? ex : null, method: 'none', confidence: null, reason: `판단 보류${dropped}`, matchedBy: null },
  };
}
