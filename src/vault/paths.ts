import type { MeetingMeta } from '../types';
import { InvalidInputError } from './model';
import { isIsoDate } from './time';

export interface VaultPaths {
  root: string;
  claudeMd: string;
  agentsMd: string;
  profile: string;
  index: string;
  glossary: string;
  meetingKinds: string;
  inbox: string;
  meetingsDir: string;
  transcriptsDir: string;
  projectsDir: string;
  peopleDir: string;
  gitignore: string;
}

/** Trim, strip leading/trailing '/', collapse '//'; '' allowed. */
export function normalizeRoot(root: string): string {
  return root
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

/** Skips empty parts, joins with '/'. */
export function joinPath(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter((p) => p !== '')
    .join('/');
}

/** gitignore is '.gitignore' at ADAPTER root, not under root. */
export function vaultPaths(root: string): VaultPaths {
  const r = normalizeRoot(root);
  return {
    root: r,
    claudeMd: joinPath(r, 'CLAUDE.md'),
    agentsMd: joinPath(r, 'AGENTS.md'),
    profile: joinPath(r, '00 Context', 'Profile.md'),
    index: joinPath(r, '00 Context', 'Index.md'),
    glossary: joinPath(r, '00 Context', 'Glossary.md'),
    meetingKinds: joinPath(r, '00 Context', 'Meeting Kinds.md'),
    inbox: joinPath(r, 'Inbox'),
    meetingsDir: joinPath(r, 'Meetings'),
    transcriptsDir: joinPath(r, 'Transcripts'),
    projectsDir: joinPath(r, 'Projects'),
    peopleDir: joinPath(r, 'People'),
    gitignore: '.gitignore',
  };
}

// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS_RE = /[\\/:*?"<>|#^[\]\u0000-\u001f]/g;

export function sanitizeFileName(name: string, maxLen = 60, fallback = '회의'): string {
  const clean = (s: string): string =>
    s
      .replace(FORBIDDEN_CHARS_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[. ]+|[. ]+$/g, '');
  let out = clean(name);
  const cps = Array.from(out);
  if (cps.length > maxLen) out = clean(cps.slice(0, maxLen).join(''));
  return out === '' ? fallback : out;
}

export function meetingBaseName(meta: Pick<MeetingMeta, 'date' | 'startTime' | 'title'>): string {
  if (!isIsoDate(meta.date)) throw new InvalidInputError(`invalid meeting date: ${meta.date}`);
  const title = sanitizeFileName(meta.title);
  const m = meta.startTime ? /^(\d{1,2}):(\d{2})$/.exec(meta.startTime.trim()) : null;
  if (m) return `${meta.date} ${m[1].padStart(2, '0')}${m[2]} ${title}`;
  return `${meta.date} ${title}`;
}

export function withCollisionSuffix(base: string, k: number): string {
  return k <= 1 ? base : `${base} (${k})`;
}

function datePrefix(name: string, what: string): { y: string; m: string } {
  const m = /^(\d{4})-(\d{2})-\d{2}(?: |$)/.exec(name);
  if (!m) throw new InvalidInputError(`${what} name has no date prefix: ${name}`);
  return { y: m[1], m: m[2] };
}

export function meetingNotePath(root: string, meetingName: string): string {
  const { y, m } = datePrefix(meetingName, 'meeting');
  return joinPath(normalizeRoot(root), 'Meetings', y, m, `${meetingName}.md`);
}

export function transcriptNoteName(meetingName: string): string {
  return `${meetingName} (transcript)`;
}

export function transcriptNotePath(root: string, meetingName: string): string {
  const { y, m } = datePrefix(meetingName, 'meeting');
  return joinPath(normalizeRoot(root), 'Transcripts', y, m, `${transcriptNoteName(meetingName)}.md`);
}

/** Version 1 is the default transcript note; later versions are `<meeting> (transcript v<k>)`. */
export function versionedTranscriptNoteName(meetingName: string, version: number): string {
  return version <= 1 ? transcriptNoteName(meetingName) : `${meetingName} (transcript v${version})`;
}

/** Path of a transcript note of `meetingName` (same date folders as the default note) with the given note name. */
export function transcriptNotePathForName(root: string, meetingName: string, noteName: string): string {
  const { y, m } = datePrefix(meetingName, 'meeting');
  return joinPath(normalizeRoot(root), 'Transcripts', y, m, `${noteName}.md`);
}

export function projectNotePath(root: string, project: string): string {
  const p = sanitizeFileName(project, 60, '프로젝트');
  return joinPath(normalizeRoot(root), 'Projects', p, `${p}.md`);
}

export function contextPackPath(root: string, project: string): string {
  const p = sanitizeFileName(project, 60, '프로젝트');
  return joinPath(normalizeRoot(root), 'Projects', p, `${p} - context pack.md`);
}

export function personNotePath(root: string, name: string): string {
  return joinPath(normalizeRoot(root), 'People', `${sanitizeFileName(name, 60, '이름없음')}.md`);
}

/** Basename without .md. */
export function noteNameFromPath(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.replace(/\.md$/, '');
}

export function wikilink(name: string): string {
  return `[[${name}]]`;
}

/** '[[a|b]]'->'a', '[[a#h]]'->'a', '"[[a]]"'->'a', otherwise trimmed s. */
export function unwikilink(s: string): string {
  const t = s.trim();
  const m = /^(['"]?)\[\[([^\]]*)\]\]\1$/.exec(t);
  if (!m) return t;
  let inner = m[2];
  const pipe = inner.indexOf('|');
  if (pipe >= 0) inner = inner.slice(0, pipe);
  const hash = inner.indexOf('#');
  if (hash >= 0) inner = inner.slice(0, hash);
  return inner.trim();
}
