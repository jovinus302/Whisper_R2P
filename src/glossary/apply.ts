import type { Transcript } from '../types';
import { replaceTerms, type CompiledRules } from './match';
import type { TermRule } from './rule';

/** Applies the rules to `utterance.text` only (speakers, timestamps and gaps stay). Zero changes return the same object. */
export function applyRulesToTranscript(
  t: Transcript,
  c: CompiledRules,
): { transcript: Transcript; count: number; applied: TermRule[] } {
  const perRule = c.rules.map(() => 0);
  let count = 0;
  let changed = false;
  const utterances = t.utterances.map((u) => {
    const r = replaceTerms(u.text, c, 'plain');
    if (r.count === 0) return u;
    count += r.count;
    changed = true;
    r.perRule.forEach((n, i) => (perRule[i] += n));
    return { ...u, text: r.text };
  });
  if (!changed) return { transcript: t, count: 0, applied: [] };
  return {
    transcript: { ...t, utterances },
    count,
    applied: c.rules.filter((_, i) => perRule[i] > 0).map((r) => ({ ...r })),
  };
}
