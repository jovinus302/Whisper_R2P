/** Kinds note I/O: reads never throw for a missing note; writes are serialised read-modify-write. */
import type { VaultAdapter } from '../types';
import { VaultWriteError } from '../vault/model';
import { vaultPaths } from '../vault/paths';
import { parseFrontmatter } from '../vault/yaml';
import { normalizeForCompare } from '../vault/markdown';
import { parseKinds, type ParsedKinds } from './model';

export type KindsRead = ParsedKinds & { path: string; text: string | null };

export async function readKinds(vault: VaultAdapter, root: string): Promise<KindsRead> {
  const path = vaultPaths(root).meetingKinds;
  const text = await vault.read(path);
  return { ...parseKinds(text), path, text };
}

let chain: Promise<unknown> = Promise.resolve();

/** Serialised read-modify-write; the note is created on the first write (via `fn`, e.g. from KINDS_TEMPLATE). */
export function updateKinds(
  vault: VaultAdapter,
  root: string,
  fn: (text: string | null) => { text: string; changed: boolean },
): Promise<{ written: string[]; text: string }> {
  const run = async (): Promise<{ written: string[]; text: string }> => {
    const path = vaultPaths(root).meetingKinds;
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

/** The vault owner's names: Profile.md frontmatter `name` plus the kinds note's `me`, non-empty and de-duplicated. */
export async function readUserNames(vault: VaultAdapter, root: string, kinds: Pick<ParsedKinds, 'me'>): Promise<string[]> {
  const profile = await vault.read(vaultPaths(root).profile).catch(() => null);
  const raw = profile === null ? null : parseFrontmatter(profile).data['name'];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of [typeof raw === 'string' ? raw : '', ...kinds.me]) {
    const t = n.trim();
    const k = normalizeForCompare(t);
    if (k === '' || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}
