/** Glossary note I/O: reads never throw for a missing note; writes are serialised read-modify-write. */
import type { VaultAdapter } from '../types';
import { VaultWriteError } from '../vault/model';
import { vaultPaths } from '../vault/paths';
import { parseGlossary, type ParsedGlossary } from './model';

export interface GlossaryRead {
  path: string;
  text: string | null;
  parsed: ParsedGlossary;
}

export async function readGlossary(vault: VaultAdapter, root: string): Promise<GlossaryRead> {
  const path = vaultPaths(root).glossary;
  let text: string | null = null;
  try {
    text = await vault.read(path);
  } catch {
    text = null;
  }
  return { path, text, parsed: parseGlossary(text ?? '') };
}

let chain: Promise<unknown> = Promise.resolve();

/** Serialised read-modify-write; creates the note from GLOSSARY_TEMPLATE on the first write (via `fn`). */
export function updateGlossary(
  vault: VaultAdapter,
  root: string,
  fn: (text: string | null) => { text: string; changed: boolean },
): Promise<{ written: string[]; text: string }> {
  const run = async (): Promise<{ written: string[]; text: string }> => {
    const path = vaultPaths(root).glossary;
    const cur = await vault.read(path);
    const r = fn(cur);
    if (!r.changed) return { written: [], text: r.text };
    try {
      await vault.mkdirp(path.slice(0, path.lastIndexOf('/')));
      await vault.write(path, r.text);
    } catch (e) {
      throw new VaultWriteError(path, [], e);
    }
    return { written: [path], text: r.text };
  };
  const p = chain.then(run, run);
  chain = p.catch(() => undefined);
  return p;
}
