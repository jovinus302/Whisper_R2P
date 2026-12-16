import { UNSORTED_PROJECT, normalizeForCompare, unwikilink, weekdayKo } from '../../vault';
import { KIND_UNSET, kindByName, type MeetingKindDef } from '../../kinds/model';

/** Filter value of the kind facet "미지정" (rows without a usable kind). */
export const KIND_FILTER_UNSET = '\u0000unset';

export interface MeetingRow {
  path: string;
  name: string;
  /** 'YYYY-MM-DD' ('' if unknown). */
  date: string;
  /** 'HH:mm'. */
  start: string | null;
  sortKey: string;
  title: string;
  project: string | null;
  attendees: string[];
  durationMin: number | null;
  hasTranscript: boolean;
  reviewed: boolean;
  /** Project proposed for an Unsorted meeting (frontmatter `suggested_project`); null when absent. */
  suggestedProject: string | null;
  /** Frontmatter `meeting_kind`; null = key absent or 미지정. */
  kind: string | null;
  /** `meeting_kind_auto: true`. */
  kindAuto: boolean;
  /** `summary_speakers: generic`: the summary is based on unnamed speakers (home pill "화자 미지정"). */
  speakersGeneric?: boolean;
  /** `attendees_inferred: true`: the attendee list is a guess (not counted in person usage). */
  attendeesInferred?: boolean;
  /** `source_kind: minutes`: imported from already-written minutes (home pill "회의록"). */
  minutes?: true;
  mtime: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function plainStrings(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const out: string[] = [];
  for (const x of list) {
    if (typeof x !== 'string') continue;
    const t = unwikilink(x).trim();
    if (t !== '') out.push(t);
  }
  return out;
}

export function buildMeetingRow(
  f: { path: string; basename: string; mtime: number },
  fm: Record<string, unknown> | null | undefined,
  meetingsDir: string,
): MeetingRow | null {
  if (!f.path.startsWith(`${meetingsDir}/`) || !f.path.endsWith('.md')) return null;
  if (!fm || fm.type !== 'meeting') return null;
  const title = typeof fm.title === 'string' && fm.title.trim() !== '' ? fm.title.trim() : f.basename;
  const projectRaw = typeof fm.project === 'string' ? unwikilink(fm.project).trim() : '';
  const project = projectRaw === '' ? null : projectRaw;
  const fmDate = typeof fm.date === 'string' ? fm.date.trim() : '';
  const nameDate = /^(\d{4}-\d{2}-\d{2}) /.exec(f.basename)?.[1] ?? '';
  const date = DATE_RE.test(fmDate) ? fmDate : nameDate;
  const sm = typeof fm.start === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(fm.start.trim()) : null;
  const start = sm ? `${sm[1].padStart(2, '0')}:${sm[2]}` : null;
  const dur = fm.duration_min;
  const kindRaw = typeof fm.meeting_kind === 'string' ? fm.meeting_kind.trim() : '';
  const kind = kindRaw === '' || normalizeForCompare(kindRaw) === normalizeForCompare(KIND_UNSET) ? null : kindRaw;
  return {
    path: f.path,
    name: f.basename,
    date,
    start,
    sortKey: `${date} ${start ?? '00:00'} ${f.basename}`,
    title,
    project,
    attendees: plainStrings(fm.attendees),
    durationMin: typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? dur : null,
    hasTranscript: typeof fm.transcript === 'string' && fm.transcript.trim() !== '',
    reviewed: fm.status === 'reviewed',
    suggestedProject: typeof fm.suggested_project === 'string' && fm.suggested_project.trim() !== '' ? unwikilink(fm.suggested_project).trim() : null,
    kind,
    kindAuto: kind !== null && fm.meeting_kind_auto === true,
    ...(fm.summary_speakers === 'generic' ? { speakersGeneric: true } : {}),
    ...(fm.attendees_inferred === true ? { attendeesInferred: true } : {}),
    ...(fm.source_kind === 'minutes' ? { minutes: true as const } : {}),
    mtime: f.mtime,
  };
}

export function sortRows(rows: MeetingRow[]): MeetingRow[] {
  return [...rows].sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));
}

export interface RowFilter {
  query: string;
  project: string | null;
  /** null = 전체, KIND_FILTER_UNSET = 미지정, else the kind name. */
  kind?: string | null;
}

export function queryTokens(q: string): string[] {
  return q
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== '');
}

function isUnsorted(r: MeetingRow): boolean {
  return r.project === null || r.project === UNSORTED_PROJECT;
}

export function filterRows(rows: MeetingRow[], f: RowFilter, summaryOf?: (path: string) => string | null | undefined): MeetingRow[] {
  const tokens = queryTokens(f.query);
  return rows.filter((r) => {
    if (f.project !== null) {
      if (f.project === UNSORTED_PROJECT ? !isUnsorted(r) : r.project !== f.project) return false;
    }
    if (f.kind !== undefined && f.kind !== null) {
      if (f.kind === KIND_FILTER_UNSET ? r.kind !== null : r.kind === null || normalizeForCompare(r.kind) !== normalizeForCompare(f.kind)) return false;
    }
    if (tokens.length === 0) return true;
    const hay = [r.title, r.project ?? '', r.kind ?? '', r.attendees.join(' '), r.date, r.name, summaryOf?.(r.path) ?? '']
      .join(' ')
      .normalize('NFC')
      .toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export interface ProjectFacet {
  key: string | null;
  label: string;
  count: number;
}

export function projectFacets(rows: MeetingRow[]): ProjectFacet[] {
  const newestFirst = sortRows(rows);
  const named = new Map<string, number>();
  let unsorted = 0;
  for (const r of newestFirst) {
    if (isUnsorted(r)) unsorted += 1;
    else named.set(r.project as string, (named.get(r.project as string) ?? 0) + 1);
  }
  // Map keeps first-insertion order = order of each project's newest meeting.
  const out: ProjectFacet[] = [{ key: null, label: '전체', count: rows.length }];
  for (const [name, count] of named) out.push({ key: name, label: name, count });
  if (unsorted > 0) out.push({ key: UNSORTED_PROJECT, label: '미분류', count: unsorted });
  return out;
}

/**
 * Kind facets: 전체, the list kinds in priority order (zero counts included, so the order is stable), values that are
 * not in the list ("X (목록에 없음)"), and 미지정 (only when some meeting has none).
 */
export function kindFacets(rows: MeetingRow[], kinds: readonly MeetingKindDef[]): ProjectFacet[] {
  const counts = new Map<string, { label: string; count: number }>();
  let unset = 0;
  for (const r of rows) {
    if (r.kind === null) {
      unset += 1;
      continue;
    }
    const found = kindByName(kinds, r.kind);
    const key = found ? found.name : r.kind;
    const e = counts.get(normalizeForCompare(key)) ?? { label: key, count: 0 };
    e.count += 1;
    counts.set(normalizeForCompare(key), e);
  }
  const out: ProjectFacet[] = [{ key: null, label: '전체', count: rows.length }];
  const listed = new Set<string>();
  for (const k of kinds) {
    listed.add(normalizeForCompare(k.name));
    out.push({ key: k.name, label: k.name, count: counts.get(normalizeForCompare(k.name))?.count ?? 0 });
  }
  for (const [norm, e] of counts) {
    if (!listed.has(norm)) out.push({ key: e.label, label: `${e.label} (목록에 없음)`, count: e.count });
  }
  if (unset > 0) out.push({ key: KIND_FILTER_UNSET, label: '미지정', count: unset });
  return out;
}

export interface MonthGroup {
  key: string;
  label: string;
  rows: MeetingRow[];
}

export function groupByMonth(rows: MeetingRow[]): MonthGroup[] {
  const groups: MonthGroup[] = [];
  const byKey = new Map<string, MonthGroup>();
  for (const r of rows) {
    const key = r.date === '' ? '' : r.date.slice(0, 7);
    let g = byKey.get(key);
    if (!g) {
      g = { key, label: key === '' ? '날짜 없음' : `${key.slice(0, 4)}년 ${Number(key.slice(5, 7))}월`, rows: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    g.rows.push(r);
  }
  const noDate = groups.findIndex((g) => g.key === '');
  if (noDate >= 0 && noDate !== groups.length - 1) groups.push(groups.splice(noDate, 1)[0]);
  return groups;
}

export function formatAttendees(list: string[], max = 2): string {
  if (list.length === 0) return '';
  if (list.length <= max) return list.join(', ');
  return `${list.slice(0, max).join(', ')} 외 ${list.length - max}명`;
}

export function formatMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (h === 0) return `${m}분`;
  return m === 0 ? `${h}시간` : `${h}시간 ${m}분`;
}

export function rowMetaLine(r: MeetingRow): string {
  const parts: string[] = [];
  if (r.start) parts.push(r.start);
  if (r.durationMin !== null) parts.push(formatMinutes(r.durationMin));
  const a = formatAttendees(r.attendees);
  if (a !== '') parts.push(a);
  return parts.join(' · ');
}

export function formatMeetingDate(date: string, start: string | null): string {
  const m = DATE_RE.test(date) ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  if (!m) return date;
  const base = `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일 (${weekdayKo(date)})`;
  return start ? `${base} ${start}` : base;
}

export function dayParts(date: string): { day: string; weekday: string } {
  const m = DATE_RE.test(date) ? /^\d{4}-\d{2}-(\d{2})$/.exec(date) : null;
  if (!m) return { day: '?', weekday: '' };
  return { day: String(Number(m[1])), weekday: weekdayKo(date) };
}
