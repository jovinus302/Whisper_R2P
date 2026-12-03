/** People stubs: the ONLY writer of People/*.md. Creates stubs and trashes untouched stubs; never edits a note. */
import type { VaultAdapter } from '../types';
import { SPEAKER_LABEL_RE } from './model';
import { joinPath, normalizeRoot, noteNameFromPath, personNotePath, sanitizeFileName } from './paths';
import { localDate } from './time';
import { parseFrontmatter, renderFrontmatter } from './yaml';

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

/** A speaker/attendee spelling and a People note belong together iff their keys are equal. */
export function personKey(name: string): string {
  return sanitizeFileName(normalizeSpeakerName(name), 60, '이름없음').toLowerCase();
}

/** True only for a stub as `ensurePeopleStubs` writes it (any H1, nothing else in the note). */
export function isUntouchedStub(text: string): boolean {
  const fm = parseFrontmatter(text.replace(/\r\n/g, '\n'));
  if (!fm.present) return false;
  const keys = Object.keys(fm.data).sort();
  const ok = keys.join(',') === 'created,status,type' || keys.join(',') === 'status,type';
  if (!ok || fm.data['type'] !== 'person' || fm.data['status'] !== 'stub') return false;
  return /^# [^\n]+\n\n## 메모$/.test(fm.body.trim());
}

export interface PersonNote {
  name: string;
  path: string;
  stub: boolean;
}

export async function readPeople(vault: VaultAdapter, root: string): Promise<PersonNote[]> {
  const r = normalizeRoot(root);
  const files = (await vault.list(joinPath(r, 'People'))).filter((f) => f.endsWith('.md')).sort();
  const out: PersonNote[] = [];
  for (const path of files) {
    let stub = false;
    try {
      const text = await vault.read(path);
      stub = text !== null && isUntouchedStub(text);
    } catch {
      stub = false;
    }
    out.push({ name: noteNameFromPath(path), path, stub });
  }
  return out;
}

/** Moves a People note to the trash. Re-reads the file right before (sync safety). */
export async function trashPersonNote(
  vault: VaultAdapter,
  root: string,
  name: string,
  o: { onlyStub: boolean },
): Promise<'trashed' | 'missing' | 'touched' | 'unsupported'> {
  const path = personNotePath(root, name);
  const text = await vault.read(path);
  if (text === null) return 'missing';
  if (o.onlyStub && !isUntouchedStub(text)) return 'touched';
  if (!vault.trash) return 'unsupported';
  await vault.trash(path);
  return 'trashed';
}
