import { GLOSSARY_TEMPLATE_LINE, listProjects, readProjectContext } from '../context';
import { readGlossary } from '../glossary/store';
import { parseTermFix, type TermRule } from '../glossary/rule';
import { rulesFromGlossary } from '../glossary/match';
import { UNSORTED_PROJECT, listPeople, normalizeForCompare, normalizeRoot } from '../vault';
import { notesConfig, type AppDeps } from './deps';

const MAX_TERMS = 60;
export const MAX_HINT_TERMS = 80;
export const MAX_HINT_CHARS = 2000;
export const MAX_MISHEARD = 20;
const MAX_MISHEARD_CHARS = 800;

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

/**
 * Merges term lists in order, dropping duplicates (case-insensitive) and empties. Stops at `maxTerms` terms or when the
 * `', '`-joined text would pass `maxChars`, so the prompt stays small.
 */
export function capTerms(lists: string[][], maxTerms = MAX_HINT_TERMS, maxChars = MAX_HINT_CHARS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  let chars = 0;
  for (const list of lists) {
    for (const t of list) {
      const term = t.trim();
      const key = term.toLowerCase();
      if (term === '' || seen.has(key)) continue;
      const next = chars + (out.length > 0 ? 2 : 0) + term.length;
      if (out.length >= maxTerms || next > maxChars) return out;
      seen.add(key);
      out.push(term);
      chars = next;
    }
  }
  return out;
}

/** Merges term lists, dropping duplicates and empties, capped so the prompt stays small. */
export function mergeTerms(...lists: string[][]): string[] {
  return capTerms(lists, MAX_TERMS, Infinity);
}

export interface VocabularyHints {
  /** Spellings for the transcription prompt and the summary's <glossary_terms>, prioritised and capped. */
  terms: string[];
  /**
   * People note names (minus the meeting's attendees), for the summarizer's <people> spelling only. They are NOT in
   * `terms`: as transcription glossary entries they made the model snap similar-sounding names onto them.
   */
  people: string[];
  /** At most MAX_MISHEARD known mishearings for the transcription prompt. */
  misheard: { right: string; wrong: string[] }[];
  /** Deterministic correction rules: meeting-specific first, then the glossary. */
  rules: TermRule[];
}

/**
 * Everything that helps transcription and correction: project glossary section, the vault glossary note, project
 * names, the device list and People. Every source is best effort (a failing source is skipped).
 */
export async function vocabularyHints(
  deps: AppDeps,
  o: { project?: string; attendees: string[]; meetingFixes?: string[] },
): Promise<VocabularyHints> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  let projectNames: string[] = [];
  try {
    projectNames = await listProjects(deps.vault, root);
  } catch {
    /* hints are optional */
  }
  let fromProject: string[] = [];
  const wanted = o.project?.trim() ?? '';
  if (wanted !== '' && wanted !== UNSORTED_PROJECT) {
    try {
      const key = normalizeForCompare(wanted);
      const existing = projectNames.find((p) => normalizeForCompare(p) === key);
      const ctx = existing ? await readProjectContext(deps.vault, root, existing) : null;
      if (ctx) fromProject = glossaryTerms(ctx.glossary);
    } catch {
      /* hints are optional */
    }
  }
  let entries: Awaited<ReturnType<typeof readGlossary>>['parsed']['entries'] = [];
  let rules: TermRule[] = [];
  try {
    const g = await readGlossary(deps.vault, root);
    entries = g.parsed.entries;
    rules = rulesFromGlossary(g.parsed);
  } catch {
    /* hints are optional */
  }
  let people: string[] = [];
  try {
    const known = new Set(o.attendees.map(normalizeForCompare));
    people = (await listPeople(deps.vault, root)).filter((n) => !known.has(normalizeForCompare(n)));
  } catch {
    /* hints are optional */
  }

  const withVariants = entries.filter((e) => e.variants.length > 0);
  const terms = capTerms([
    fromProject,
    withVariants.map((e) => e.term),
    entries.filter((e) => e.variants.length === 0).map((e) => e.term),
    projectNames.filter((p) => p !== UNSORTED_PROJECT),
    deps.settings.glossary,
  ]);
  const peopleNames = capTerms([people], 40, 800);

  const misheard: VocabularyHints['misheard'] = [];
  let chars = 0;
  for (const e of withVariants) {
    if (misheard.length >= MAX_MISHEARD) break;
    const wrong = e.variants.slice(0, 3);
    const len = wrong.join(' / ').length + 3 + e.term.length + (misheard.length > 0 ? 2 : 0);
    if (chars + len > MAX_MISHEARD_CHARS) break;
    chars += len;
    misheard.push({ right: e.term, wrong });
  }

  const meetingRules: TermRule[] = [];
  for (const f of o.meetingFixes ?? []) {
    const r = parseTermFix(f);
    if (r) meetingRules.push(r);
  }
  return { terms, people: peopleNames, misheard, rules: [...meetingRules, ...rules] };
}
