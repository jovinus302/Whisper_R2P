import type { NotesConfig } from '../vault';
import type { VaultAdapter } from '../types';
import {
  BLOCK,
  UNSORTED_PROJECT,
  VaultWriteError,
  escapePayload,
  findBlock,
  normalizeRoot,
  parseEntries,
  projectNotePath,
  readMeetingDoc,
} from '../vault';
import { parseDecisionLine, parseStateBlock } from './projectNote';
import { writeContextPack } from './pack';
import { writeIndex } from './indexNote';


function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanName(s: string): string {
  return s.replace(/\s+/g, ' ').trim().split(' — ').join(' - ');
}

function labelRegex(labels: string[]): RegExp | null {
  const ls = labels.filter((l) => l !== '');
  if (ls.length === 0) return null;
  ls.sort((a, b) => b.length - a.length);
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${ls.map(reEscape).join('|')})(?![\\p{N}])`, 'gu');
}

/**
 * Replaces whole speaker labels: `화자1` never matches inside `화자10`, and a label glued to a preceding letter or
 * digit is not a label. A single pass, so swaps (A->B, B->A) are safe.
 */
export function replaceSpeakerLabels(text: string, map: Record<string, string>): string {
  const re = labelRegex(Object.keys(map));
  if (!re) return text;
  return text.replace(re, (m) => map[m] ?? m);
}

/** Number of whole-label matches of `labels` in `text` (same matching as `replaceSpeakerLabels`). */
export function countSpeakerLabels(text: string, labels: string[]): number {
  const re = labelRegex(labels);
  if (!re) return 0;
  return (text.match(re) ?? []).length;
}

const ACTION_PROVENANCE = ' (출처 [[';
const OWNER_RE = / — ([^—()[\]]+?)( \(추정\))?$/;

/** The owner of an action may be renamed to a wikilink; the rest of the head only gets label replacement. */
function renameActionHead(head: string, map: Record<string, string>): string {
  const ow = OWNER_RE.exec(head);
  if (ow && Object.prototype.hasOwnProperty.call(map, ow[1].trim())) {
    const before = replaceSpeakerLabels(head.slice(0, ow.index), map);
    return `${before} — [[${cleanName(map[ow[1].trim()])}]]${ow[2] ?? ''}`;
  }
  return replaceSpeakerLabels(head, map);
}

/** Applies `fn` to the head (the text before ` (출처 [[meeting]]`) of every task line produced by this meeting. */
export function mapActionHeads(content: string, meetingName: string, fn: (head: string) => string): string {
  const marker = `${ACTION_PROVENANCE}${meetingName}]]`;
  return content
    .split('\n')
    .map((l) => {
      const cr = l.endsWith('\r');
      const line = cr ? l.slice(0, -1) : l;
      const at = line.indexOf(marker);
      if (at < 0 || !/^- \[[ xX]\] /.test(line)) return l;
      return fn(line.slice(0, at)) + line.slice(at) + (cr ? '\r' : '');
    })
    .join('\n');
}

/** Applies `fn` to the text of every decision line of this meeting (the part before the source link). */
export function mapDecisionsBlock(content: string, meetingName: string, fn: (s: string) => string): string {
  return content
    .split('\n')
    .map((l) => {
      const d = parseDecisionLine(l);
      if (!d || d.sourceNote !== meetingName) return l;
      const cr = l.endsWith('\r');
      const line = cr ? l.slice(0, -1) : l;
      const at = line.lastIndexOf(' ([[');
      if (at < 0) return l;
      return fn(line.slice(0, at)) + line.slice(at) + (cr ? '\r' : '');
    })
    .join('\n');
}

/** Applies `fn` to the payload of `state` only when it was produced by this meeting. */
export function mapStateBlock(content: string, meetingName: string, fn: (s: string) => string): string {
  if (parseStateBlock(content).source !== meetingName) return content;
  const nl = content.indexOf('\n');
  if (nl < 0) return content;
  return content.slice(0, nl + 1) + fn(content.slice(nl + 1));
}

export function mapStateHistoryBlock(content: string, meetingName: string, fn: (s: string) => string): string {
  let out = content;
  for (const e of parseEntries(content, 0).entries) {
    if (e.meta['source'] !== meetingName) continue;
    const lines = e.raw.split('\n');
    if (lines.length < 3) continue;
    const inner = fn(lines.slice(1, -1).join('\n'));
    const next = [lines[0], inner, lines[lines.length - 1]].join('\n');
    if (next !== e.raw) out = out.replace(e.raw, () => next);
  }
  return out;
}

export function mapBlock(text: string, name: string, path: string, fn: (content: string) => string): string {
  const b = findBlock(text, name, path);
  if (!b) return text;
  const next = fn(b.content);
  if (next === b.content) return text;
  const inner = next === '' ? '' : next + '\n';
  return text.slice(0, b.contentStart) + inner + text.slice(b.contentEnd);
}

export async function writeChecked(vault: VaultAdapter, path: string, content: string): Promise<void> {
  try {
    await vault.write(path, content);
  } catch (e) {
    throw new VaultWriteError(path, [], e);
  }
}

/**
 * After speakers were renamed in the transcript, rewrites the same labels inside the managed blocks of the meeting's
 * summary note (canonical), the project note (state / state history produced by this meeting, and its action and
 * decision entries) and refreshes the context pack. Text outside managed blocks and other meetings' entries are
 * untouched; running it twice changes nothing.
 */
export async function renameSpeakersInMeetingNotes(
  vault: VaultAdapter,
  cfg: NotesConfig,
  meetingPath: string,
  names: Record<string, string>,
  now: Date,
): Promise<{ written: string[] }> {
  const map: Record<string, string> = {};
  for (const [label, raw] of Object.entries(names)) {
    const name = cleanName(raw);
    if (name !== '' && name !== label) map[label] = escapePayload(name);
  }
  const written: string[] = [];
  if (Object.keys(map).length === 0) return { written };

  const root = normalizeRoot(cfg.rootFolder);
  const doc = await readMeetingDoc(vault, meetingPath);

  // 1. the meeting's canonical summary (the meta line holds no labels and is skipped)
  const text = await vault.read(meetingPath);
  if (text !== null) {
    const next = mapBlock(text, BLOCK.canonical, meetingPath, (c) => {
      const nl = c.indexOf('\n');
      return nl < 0 ? c : c.slice(0, nl + 1) + replaceSpeakerLabels(c.slice(nl + 1), map);
    });
    if (next !== text) {
      await writeChecked(vault, meetingPath, next);
      written.push(meetingPath);
    }
  }

  // 2. project note and context pack
  const project = doc.frontmatter.project;
  if (project === null || project.trim() === '' || project === UNSORTED_PROJECT) return { written };
  const notePath = projectNotePath(root, project);
  const note = await vault.read(notePath);
  if (note === null) return { written };
  let next = note;
  next = mapBlock(next, BLOCK.state, notePath, (c) => mapStateBlock(c, doc.name, (x) => replaceSpeakerLabels(x, map)));
  next = mapBlock(next, BLOCK.stateHistory, notePath, (c) => mapStateHistoryBlock(c, doc.name, (x) => replaceSpeakerLabels(x, map)));
  next = mapBlock(next, BLOCK.actions, notePath, (c) => mapActionHeads(c, doc.name, (h) => renameActionHead(h, map)));
  next = mapBlock(next, BLOCK.decisions, notePath, (c) => mapDecisionsBlock(c, doc.name, (x) => replaceSpeakerLabels(x, map)));
  const projectChanged = next !== note;
  if (projectChanged) {
    await writeChecked(vault, notePath, next);
    written.push(notePath);
  }
  // The pack embeds this meeting's canonical summary, so it is regenerated when either note changed.
  if (projectChanged || written.includes(meetingPath)) {
    for (const p of (await writeContextPack(vault, cfg, project, now)).written) written.push(p);
    if (projectChanged) for (const p of (await writeIndex(vault, cfg, now)).written) written.push(p);
  }
  return { written };
}
