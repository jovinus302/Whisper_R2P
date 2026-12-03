/** Pure helpers of the glossary screen and the backfill dialog. */
import { GLOSSARY_CATEGORIES, type GlossaryCategory, type GlossaryEntry, type ParsedGlossary } from '../../glossary/model';
import { normalizeForCompare } from '../../vault/markdown';
import type { BackfillItem } from '../../app/termFix';

export function filterEntries(parsed: ParsedGlossary, query: string): GlossaryEntry[] {
  const q = normalizeForCompare(query);
  if (q === '') return parsed.entries;
  return parsed.entries.filter((e) => [e.term, ...e.variants, e.note ?? ''].some((s) => normalizeForCompare(s).includes(q)));
}

/** Categories in the fixed order, then the entries without one. Empty groups are left out. */
export function groupEntries(entries: GlossaryEntry[]): { category: GlossaryCategory | null; entries: GlossaryEntry[] }[] {
  const order: (GlossaryCategory | null)[] = [...GLOSSARY_CATEGORIES, null];
  return order.map((category) => ({ category, entries: entries.filter((e) => e.category === category) })).filter((g) => g.entries.length > 0);
}

/** Reviewed meetings and skipped ones start unchecked. */
export function defaultChecked(item: BackfillItem): boolean {
  return !item.reviewed && item.skip === null;
}
