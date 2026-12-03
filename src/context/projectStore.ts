import type { ActionItem, ContextUpdate, ContextWriteResult, NotesConfig, ProjectContext } from '../vault';
import type { VaultAdapter } from '../types';
import {
  InvalidInputError,
  NoteNotFoundError,
  UNSORTED_PROJECT,
  VaultWriteError,
  normalizeRoot,
  noteNameFromPath,
  projectNotePath,
  vaultPaths,
} from '../vault';
import { readProjectRegistry, registerProject } from './indexNote';
import { parseProjectNote, renderNewProjectNote } from './projectNote';
import { applyContextUpdateToText } from './update';

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

export async function readProjectContext(
  vault: VaultAdapter,
  root: string,
  project: string,
): Promise<ProjectContext | null> {
  const path = projectNotePath(normalizeRoot(root), project);
  const text = await vault.read(path);
  if (text === null) return null;
  return parseProjectNote(project, path, text);
}

export async function ensureProjectNote(
  vault: VaultAdapter,
  root: string,
  project: string,
  now: Date,
  opts: { autoCreatedFrom?: string } = {},
): Promise<{ path: string; created: boolean; written: string[] }> {
  if (project === UNSORTED_PROJECT || project.trim() === '') {
    throw new InvalidInputError(`cannot create a project note for '${project}'`);
  }
  const r = normalizeRoot(root);
  const path = projectNotePath(r, project);
  if (await vault.exists(path)) return { path, created: false, written: [] };
  const written: string[] = [];
  try {
    await vault.mkdirp(dirOf(path));
    await vault.write(path, renderNewProjectNote(project, now, opts));
  } catch (e) {
    throw new VaultWriteError(path, written, e);
  }
  written.push(path);
  try {
    written.push(...(await registerProject(vault, r, project, now)));
  } catch (e) {
    if (e instanceof VaultWriteError) throw new VaultWriteError(e.path, [...written, ...e.written], e.cause);
    throw e;
  }
  return { path, created: true, written };
}

/** Writes a whole project note text (used by moves and deletes after a pure text transform). */
export async function writeProjectNoteText(vault: VaultAdapter, path: string, text: string, written: string[] = []): Promise<void> {
  try {
    await vault.write(path, text);
  } catch (e) {
    throw new VaultWriteError(path, written, e);
  }
}

export async function applyContextUpdate(
  vault: VaultAdapter,
  cfg: NotesConfig,
  update: ContextUpdate,
  now: Date,
): Promise<ContextWriteResult> {
  if (update.project === UNSORTED_PROJECT || update.project.trim() === '') {
    throw new InvalidInputError(`cannot update context of '${update.project}'`);
  }
  if (update.source.kind === 'approved') {
    if (update.source.adviceId.trim() === '' || update.source.changeIds.length === 0) {
      throw new InvalidInputError('approved context updates require adviceId and non-empty changeIds');
    }
  } else if (update.source.meetingNote.trim() === '') {
    throw new InvalidInputError('meeting context updates require meetingNote');
  }
  const path = projectNotePath(normalizeRoot(cfg.rootFolder), update.project);
  const text = await vault.read(path);
  if (text === null) throw new NoteNotFoundError(path);
  const res = applyContextUpdateToText(text, update, cfg, now, path);
  const written: string[] = [];
  if (res.changed) {
    try {
      await vault.write(path, res.text);
    } catch (e) {
      throw new VaultWriteError(path, written, e);
    }
    written.push(path);
  }
  return { project: update.project, path, changed: res.changed, written, report: res.report };
}

export async function listProjects(vault: VaultAdapter, root: string): Promise<string[]> {
  const r = normalizeRoot(root);
  const names = new Set<string>(await readProjectRegistry(vault, r));
  for (const entry of await vault.list(vaultPaths(r).projectsDir)) {
    const base = entry.slice(entry.lastIndexOf('/') + 1);
    if (!base.toLowerCase().endsWith('.md')) names.add(noteNameFromPath(base));
  }
  names.delete(UNSORTED_PROJECT);
  return [...names].filter((n) => n.trim() !== '').sort();
}

export function openActions(ctx: ProjectContext): ActionItem[] {
  return ctx.actions.filter((a) => !a.done);
}
