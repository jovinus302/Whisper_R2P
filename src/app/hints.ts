import { GLOSSARY_TEMPLATE_LINE } from '../context';

const MAX_TERMS = 60;

/** Extracts terms from the glossary section text ("- 용어: 설명" lines) of a project note. */
export function glossaryTerms(glossaryText: string): string[] {
  const out: string[] = [];
  for (const raw of glossaryText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line === GLOSSARY_TEMPLATE_LINE) continue;
    const body = line.replace(/^[-*+]\s+/, '').replace(/\*\*/g, '').trim();
    const m = /^(.+?)\s*[:：]/.exec(body);
    const term = (m ? m[1] : body).trim();
    if (term !== '' && term !== '용어' && term.length <= 40) out.push(term);
  }
  return out;
}

/** Merges term lists, dropping duplicates and empties, capped so the prompt stays small. */
export function mergeTerms(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const t of list) {
      const term = t.trim();
      const key = term.toLowerCase();
      if (term === '' || seen.has(key)) continue;
      seen.add(key);
      out.push(term);
    }
  }
  return out.slice(0, MAX_TERMS);
}
