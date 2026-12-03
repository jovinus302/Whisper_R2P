/** People stubs: the ONLY writer of People/*.md (create-only). */
import type { VaultAdapter } from '../types';
import { SPEAKER_LABEL_RE } from './model';
import { joinPath, normalizeRoot, noteNameFromPath, personNotePath, sanitizeFileName } from './paths';
import { localDate } from './time';
import { renderFrontmatter } from './yaml';

/** Speaker name as stored: single spaces, no ` — ` (managed blocks use ` - `), no characters that break wikilinks/headers. */
export function normalizeSpeakerName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().split(' — ').join(' - ').replace(/[[\]|*]/g, '').trim();
}

export async function listPeople(vault: VaultAdapter, root: string): Promise<string[]> {
  const files = await vault.list(joinPath(normalizeRoot(root), 'People'));
  return files
    .filter((f) => f.endsWith('.md'))
    .map((f) => noteNameFromPath(f))
    .sort();
}

function renderPersonStub(name: string, now: Date): string {
  return (
    renderFrontmatter([
      ['type', 'person'],
      ['status', 'stub'],
      ['created', localDate(now)],
    ]) + `# ${name}\n\n## 메모\n\n`
  );
}

export async function ensurePeopleStubs(
  vault: VaultAdapter,
  root: string,
  names: string[],
  now: Date,
): Promise<{ created: string[]; failed: string[] }> {
  const created: string[] = [];
  const failed: string[] = [];
  const seen = new Set<string>();
  const r = normalizeRoot(root);
  let dirMade = false;
  for (const raw of names) {
    const trimmed = raw.trim();
    if (trimmed === '' || SPEAKER_LABEL_RE.test(trimmed)) continue;
    const name = sanitizeFileName(trimmed, 60, '이름없음');
    if (seen.has(name)) continue;
    seen.add(name);
    const path = personNotePath(r, name);
    try {
      if (await vault.exists(path)) continue;
      if (!dirMade) {
        await vault.mkdirp(joinPath(r, 'People'));
        dirMade = true;
      }
      await vault.write(path, renderPersonStub(name, now));
      created.push(name);
    } catch {
      failed.push(name);
    }
  }
  return { created, failed };
}
