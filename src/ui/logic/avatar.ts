import { SPEAKER_LABEL_RE } from '../../vault';

function chars(s: string): string[] {
  return Array.from(s);
}

function lcpLength(names: string[][]): number {
  let n = 0;
  for (;;) {
    const c = names[0][n];
    if (c === undefined || names.some((x) => x[n] !== c)) return n;
    n++;
  }
}

/**
 * Short avatar label per speaker name, distinct within the given set where possible:
 * 'Speaker 2' / '화자 2' -> '2'; a first character that is unique -> that character; names that share a first
 * character -> the first character after their common prefix ('참석자A' / '참석자B' -> 'A' / 'B').
 */
export function avatarLabels(names: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const named: string[] = [];
  for (const raw of names) {
    const n = raw.trim();
    if (n === '' || out.has(raw)) continue;
    if (SPEAKER_LABEL_RE.test(n)) {
      out.set(raw, /(\d+)$/.exec(n)?.[1] ?? '?');
    } else if (!named.includes(raw)) {
      named.push(raw);
    }
  }
  const groups = new Map<string, string[]>();
  for (const raw of named) {
    const first = chars(raw.trim())[0] ?? '?';
    const g = groups.get(first);
    if (g) g.push(raw);
    else groups.set(first, [raw]);
  }
  for (const [first, group] of groups) {
    if (group.length === 1) {
      out.set(group[0], first);
      continue;
    }
    const cs = group.map((g) => chars(g.trim()));
    const at = lcpLength(cs);
    const labels = cs.map((c) => (c[at] !== undefined ? c[at].toUpperCase() : first));
    const unique = new Set(labels).size === labels.length;
    group.forEach((raw, i) => out.set(raw, unique ? labels[i] : `${first}${i + 1}`));
  }
  return out;
}
