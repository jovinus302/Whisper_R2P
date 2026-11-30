import type { MeetingRef, NotesConfig } from '../vault';
import type { VaultAdapter } from '../types';
import {
  BLOCK,
  UNSORTED_PROJECT,
  VaultWriteError,
  firstTextLine,
  listMeetings,
  localDate,
  normalizeForCompare,
  normalizeRoot,
  parseFrontmatter,
  patchFrontmatter,
  projectNotePath,
  readMeetingDoc,
  renderBlock,
  renderFrontmatter,
  replaceBlock,
  vaultPaths,
  wikilink,
} from '../vault';
import { parseProjectNote } from './projectNote';

const INDEX_TITLE = '# R2P 인덱스';
const STATE_PREVIEW_CHARS = 80;

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function uniqueSorted(names: string[]): string[] {
  return [...new Set(names.filter((n) => n.trim() !== '' && n !== UNSORTED_PROJECT))].sort();
}

async function writeChecked(vault: VaultAdapter, path: string, content: string): Promise<void> {
  try {
    const dir = dirOf(path);
    if (dir !== '') await vault.mkdirp(dir);
    await vault.write(path, content);
  } catch (e) {
    throw new VaultWriteError(path, [], e);
  }
}

export async function readProjectRegistry(vault: VaultAdapter, root: string): Promise<string[]> {
  const text = await vault.read(vaultPaths(normalizeRoot(root)).index);
  if (text === null) return [];
  const v = parseFrontmatter(text).data['projects'];
  if (Array.isArray(v)) return uniqueSorted(v.map((s) => String(s)));
  if (typeof v === 'string' && v.trim() !== '') return uniqueSorted([v]);
  return [];
}

/** Writes the registry into Index.md frontmatter, creating the file when absent. Returns true if written. */
async function setRegistry(vault: VaultAdapter, root: string, projects: string[], now: Date): Promise<boolean> {
  const path = vaultPaths(normalizeRoot(root)).index;
  const text = await vault.read(path);
  if (text === null) {
    const fresh =
      renderFrontmatter([
        ['type', 'r2p-index'],
        ['updated', localDate(now)],
        ['projects', projects],
      ]) +
      `${INDEX_TITLE}\n\n${renderBlock(BLOCK.index, '')}\n`;
    await writeChecked(vault, path, fresh);
    return true;
  }
  const next = patchFrontmatter(text, [['projects', projects]]);
  if (next === text) return false;
  await writeChecked(vault, path, next);
  return true;
}

/** Adds `project` to the registry (sorted, unique). Returns the written paths (empty if already registered). */
export async function registerProject(vault: VaultAdapter, root: string, project: string, now: Date): Promise<string[]> {
  if (project.trim() === '' || project === UNSORTED_PROJECT) return [];
  const current = await readProjectRegistry(vault, root);
  if (current.includes(project)) return [];
  const wrote = await setRegistry(vault, root, uniqueSorted([...current, project]), now);
  return wrote ? [vaultPaths(normalizeRoot(root)).index] : [];
}

function firstLine(text: string): string {
  const line = firstTextLine(text);
  if (line === '') return '';
  return Array.from(line).length > STATE_PREVIEW_CHARS ? Array.from(line).slice(0, STATE_PREVIEW_CHARS).join('') + '…' : line;
}

export async function writeIndex(
  vault: VaultAdapter,
  cfg: NotesConfig,
  now: Date,
): Promise<{ path: string; written: string[] }> {
  const root = normalizeRoot(cfg.rootFolder);
  const path = vaultPaths(root).index;
  const registry = await readProjectRegistry(vault, root);

  const projectLines: string[] = [];
  for (const p of registry) {
    const notePath = projectNotePath(root, p);
    const text = await vault.read(notePath);
    if (text === null) {
      projectLines.push(`- ${wikilink(p)} — (노트 없음)`);
      continue;
    }
    try {
      const ctx = parseProjectNote(p, notePath, text);
      const open = ctx.actions.filter((a) => !a.done).length;
      const first = firstLine(ctx.state);
      projectLines.push(`- ${wikilink(p)} — ${first === '' ? '(상태 없음)' : first} · 열린 액션 ${open}`);
    } catch {
      projectLines.push(`- ${wikilink(p)} — (노트를 읽을 수 없음)`);
    }
  }

  const meetingLines: string[] = [];
  const refs = (await listMeetings(vault, root, now)).slice(0, cfg.indexRecentMeetings);
  for (const ref of refs) {
    let project: string | null = null;
    try {
      project = (await readMeetingDoc(vault, ref.path)).frontmatter.project;
    } catch {
      project = null;
    }
    meetingLines.push(`- ${wikilink(ref.name)} · ${project === null || project === UNSORTED_PROJECT ? '미분류' : project}`);
  }

  const blockContent = [
    '## 프로젝트',
    ...(projectLines.length > 0 ? projectLines : ['- (없음)']),
    '## 최근 회의',
    ...(meetingLines.length > 0 ? meetingLines : ['- (없음)']),
  ].join('\n');

  const existing = await vault.read(path);
  let next: string;
  if (existing === null) {
    next =
      renderFrontmatter([
        ['type', 'r2p-index'],
        ['updated', localDate(now)],
        ['projects', registry],
      ]) + `${INDEX_TITLE}\n\n${renderBlock(BLOCK.index, blockContent)}\n`;
  } else {
    const body = replaceBlock(existing, BLOCK.index, blockContent, { kind: 'append', heading: null }, path);
    next = patchFrontmatter(body, [
      ['type', 'r2p-index'],
      ['projects', registry],
    ]);
    if (next !== existing) next = patchFrontmatter(next, [['updated', localDate(now)]]);
  }
  if (next === existing) return { path, written: [] };
  await writeChecked(vault, path, next);
  return { path, written: [path] };
}

export async function rebuildProjectRegistry(
  vault: VaultAdapter,
  cfg: NotesConfig,
  now: Date,
): Promise<{ projects: string[]; written: string[] }> {
  const root = normalizeRoot(cfg.rootFolder);
  const written: string[] = [];
  const candidates = new Set<string>(await readProjectRegistry(vault, root));
  const fromMeetings = new Set<string>();
  for (const ref of await listMeetings(vault, root, now)) {
    try {
      const p = (await readMeetingDoc(vault, ref.path)).frontmatter.project;
      if (p !== null && p !== UNSORTED_PROJECT && p.trim() !== '') fromMeetings.add(p);
    } catch {
      // unreadable meeting notes are skipped
    }
  }
  for (const p of fromMeetings) candidates.add(p);
  const projects: string[] = [];
  for (const p of candidates) {
    // a registered/meeting project stays if its note exists or a meeting still references it
    if (fromMeetings.has(p) || (await vault.exists(projectNotePath(root, p)))) projects.push(p);
  }
  const final = uniqueSorted(projects);
  if (await setRegistry(vault, root, final, now)) written.push(vaultPaths(root).index);
  const idx = await writeIndex(vault, cfg, now);
  for (const w of idx.written) if (!written.includes(w)) written.push(w);
  return { projects: final, written };
}

/** Meetings whose project is empty or Unsorted (the inbox), newest first. Scans on demand only. */
export async function listUnsortedMeetings(vault: VaultAdapter, cfg: NotesConfig, now: Date): Promise<MeetingRef[]> {
  const root = normalizeRoot(cfg.rootFolder);
  const out: MeetingRef[] = [];
  for (const ref of await listMeetings(vault, root, now)) {
    try {
      const fm = (await readMeetingDoc(vault, ref.path)).frontmatter;
      const p = fm.project;
      if (p === null || p.trim() === '' || normalizeForCompare(p) === normalizeForCompare(UNSORTED_PROJECT)) {
        out.push(fm.suggestedProject ? { ...ref, suggestedProject: fm.suggestedProject } : ref);
      }
    } catch {
      // unreadable meeting notes are skipped
    }
  }
  return out;
}
