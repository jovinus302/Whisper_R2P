import type { Transcript } from '../types';
import { GAP_RE, HEADER_RE, escapeTextLine, unescapeTextLine } from '../vault/transcriptNote';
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

/**
 * Edits an existing transcript NOTE in place: only utterance text lines change. Frontmatter (with any extra keys),
 * everything before the first header, header lines, gap lines and blank lines stay byte-exact.
 */
export function rewriteTranscriptText(text: string, c: CompiledRules): { text: string; count: number; perRule: number[] } {
  const perRule = c.rules.map(() => 0);
  const lines = text.split('\n');
  let i = 0;
  if (lines.length > 0 && lines[0].replace(/\r$/, '') === '---') {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j].replace(/\r$/, '') === '---') {
        i = j + 1;
        break;
      }
    }
  }
  let count = 0;
  let started = false;
  for (; i < lines.length; i++) {
    const cr = lines[i].endsWith('\r') ? '\r' : '';
    const line = cr ? lines[i].slice(0, -1) : lines[i];
    if (HEADER_RE.test(line)) {
      started = true;
      continue;
    }
    if (!started || GAP_RE.test(line) || line.trim() === '') continue;
    const r = replaceTerms(unescapeTextLine(line), c, 'plain');
    if (r.count === 0) continue;
    count += r.count;
    r.perRule.forEach((n, k) => (perRule[k] += n));
    lines[i] = escapeTextLine(r.text) + cr;
  }
  return { text: count > 0 ? lines.join('\n') : text, count, perRule };
}
