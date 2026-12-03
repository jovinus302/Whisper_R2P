import { readGlossary, updateGlossary, type GlossaryRead } from '../glossary/store';
import {
  stripConflictMarkers,
  removeGlossaryEntry,
  upsertGlossaryEntry,
  validateGlossaryTerm,
  validateGlossaryVariant,
  type GlossaryUpsert,
} from '../glossary/model';
import { InvalidInputError, normalizeRoot } from '../vault';
import { notesConfig, type AppDeps } from './deps';

function rootOf(deps: AppDeps): string {
  return normalizeRoot(notesConfig(deps.settings).rootFolder);
}

export async function loadGlossary(deps: AppDeps): Promise<GlossaryRead> {
  return readGlossary(deps.vault, rootOf(deps));
}

export async function saveGlossaryEntry(
  deps: AppDeps,
  u: GlossaryUpsert,
  mode: 'merge' | 'replace',
  oldTerm?: string,
): Promise<{ written: string[]; moved: { variant: string; from: string }[] }> {
  const termMsg = validateGlossaryTerm(u.term);
  if (termMsg) throw new InvalidInputError(termMsg);
  for (const v of u.variants ?? []) {
    const m = validateGlossaryVariant(v, u.term);
    if (m) throw new InvalidInputError(m);
  }
  let moved: { variant: string; from: string }[] = [];
  const r = await updateGlossary(deps.vault, rootOf(deps), (text) => {
    const x = upsertGlossaryEntry(text, { ...u, term: u.term.trim() }, mode, oldTerm);
    moved = x.moved;
    return x;
  });
  return { written: r.written, moved };
}

export async function deleteGlossaryEntry(deps: AppDeps, term: string): Promise<{ written: string[] }> {
  const r = await updateGlossary(deps.vault, rootOf(deps), (text) =>
    text === null ? { text: '', changed: false } : removeGlossaryEntry(text, term),
  );
  return { written: r.written };
}

export async function cleanGlossaryConflicts(deps: AppDeps): Promise<{ written: string[] }> {
  const r = await updateGlossary(deps.vault, rootOf(deps), (text) =>
    text === null ? { text: '', changed: false } : stripConflictMarkers(text),
  );
  return { written: r.written };
}

/** Moves settings.glossary into the note (merge, no variants), then empties the setting and persists it. */
export async function importDeviceGlossary(deps: AppDeps): Promise<{ added: number; written: string[] }> {
  const terms = deps.settings.glossary.map((t) => t.trim()).filter((t) => t !== '' && validateGlossaryTerm(t) === null);
  let added = 0;
  const written: string[] = [];
  if (terms.length > 0) {
    const r = await updateGlossary(deps.vault, rootOf(deps), (text) => {
      let cur = text;
      let changed = false;
      added = 0;
      for (const t of terms) {
        const x = upsertGlossaryEntry(cur, { term: t }, 'merge');
        if (x.changed) {
          cur = x.text;
          changed = true;
          added++;
        }
      }
      return { text: cur ?? '', changed };
    });
    written.push(...r.written);
  }
  deps.settings.glossary = [];
  await deps.persistSettings?.();
  return { added, written };
}
