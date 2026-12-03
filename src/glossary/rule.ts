/** A glossary correction rule and its audit text ("wrong → right", as stored in a meeting's `term_fixes`). */
export interface TermRule {
  wrong: string;
  right: string;
}

export function formatTermFix(r: TermRule): string {
  return `${r.wrong} → ${r.right}`;
}

/** Inverse of `formatTermFix`; also accepts '->'. */
export function parseTermFix(s: string): TermRule | null {
  const m = /^([\s\S]+?)\s*(?:→|->)\s*([\s\S]+)$/.exec(s.trim());
  if (!m) return null;
  const wrong = m[1].trim();
  const right = m[2].trim();
  if (wrong === '' || right === '') return null;
  return { wrong, right };
}
