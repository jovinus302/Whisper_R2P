/**
 * Order of the people offered when a speaker is chosen: people already in this meeting, then the people the user
 * meets most (attendees of meetings across the vault, recent and same-project meetings count more), then the rest.
 * Built only from data the meeting index already holds (frontmatter `attendees`, `date`, `project`): no note is read.
 */
import { UNSORTED_PROJECT } from '../../vault';
import type { MeetingRow } from './meetingRows';
import { isUnnamedLabel } from './speakers';

export const PERSON_RANK = {
  /** A meeting this many days old or younger counts `recentFactor` times. */
  recentDays: 30,
  recentFactor: 2,
  /** A meeting of the same project as the current one counts this many times (multiplies with the recent factor). */
  sameProjectFactor: 2,
  /** Chips shown under an input (naming modal). */
  chipCount: 8,
} as const;

export interface RankMeeting {
  path: string;
  /** 'YYYY-MM-DD' or ''. */
  date: string;
  project: string | null;
  /** Names that appear in the meeting (frontmatter attendees; real names only). */
  people: string[];
}

export interface PersonScore {
  name: string;
  score: number;
}

export function personKeyOf(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

function dayNumber(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000) : null;
}

/** Usage score per person: each meeting adds 1 (x recentFactor when recent, x sameProjectFactor in the same project). */
export function personUsage(
  meetings: readonly RankMeeting[],
  o: { now: Date; project: string | null; excludePath?: string },
): Map<string, PersonScore> {
  const out = new Map<string, PersonScore>();
  const today = Math.floor(Date.UTC(o.now.getFullYear(), o.now.getMonth(), o.now.getDate()) / 86400000);
  const project = o.project !== null && o.project !== UNSORTED_PROJECT ? o.project : null;
  for (const m of meetings) {
    if (m.path === o.excludePath) continue;
    const d = dayNumber(m.date);
    let w = 1;
    if (d !== null && today - d <= PERSON_RANK.recentDays) w *= PERSON_RANK.recentFactor;
    if (project !== null && m.project === project) w *= PERSON_RANK.sameProjectFactor;
    const seen = new Set<string>();
    for (const raw of m.people) {
      const name = raw.trim();
      const key = personKeyOf(name);
      if (name === '' || isUnnamedLabel(name) || seen.has(key)) continue;
      seen.add(key);
      const e = out.get(key);
      if (e) e.score += w;
      else out.set(key, { name, score: w });
    }
  }
  return out;
}

export interface RankedPeople {
  /** In this meeting (speakers, attendees), by usage score then given order. */
  inMeeting: string[];
  /** Used in other meetings, by score, ties alphabetical. */
  frequent: string[];
  /** Everyone else, alphabetical. */
  rest: string[];
}

/** Everyone offered, in the order inMeeting, frequent, rest. */
export function flattenRanked(r: RankedPeople): string[] {
  return [...r.inMeeting, ...r.frequent, ...r.rest];
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `inMeeting`: names present in this meeting (given order breaks ties); `people`: People notes (and any other known
 * names); `usage`: from `personUsage`. Unnamed labels and `exclude` never appear; names are unique case-insensitively.
 */
export function rankPeople(o: {
  inMeeting: readonly string[];
  people: readonly string[];
  usage: ReadonlyMap<string, PersonScore>;
  exclude?: readonly string[];
}): RankedPeople {
  const seen = new Set((o.exclude ?? []).map(personKeyOf));
  const take = (raw: string): string | null => {
    const n = raw.trim();
    const k = personKeyOf(n);
    if (n === '' || isUnnamedLabel(n) || seen.has(k)) return null;
    seen.add(k);
    return n;
  };
  const scoreOf = (n: string): number => o.usage.get(personKeyOf(n))?.score ?? 0;
  const inMeeting: string[] = [];
  for (const raw of o.inMeeting) {
    const n = take(raw);
    if (n !== null) inMeeting.push(n);
  }
  inMeeting.sort((a, b) => scoreOf(b) - scoreOf(a)); // stable: ties keep the given order
  const pool: string[] = [];
  for (const raw of o.people) {
    const n = take(raw);
    if (n !== null) pool.push(n);
  }
  // people met in meetings but without a People note still count
  for (const [k, e] of o.usage) {
    if (seen.has(k)) continue;
    seen.add(k);
    pool.push(e.name);
  }
  const frequent = pool.filter((n) => scoreOf(n) > 0).sort((a, b) => scoreOf(b) - scoreOf(a) || byName(a, b));
  const rest = pool.filter((n) => scoreOf(n) <= 0).sort(byName);
  return { inMeeting, frequent, rest };
}

export interface PersonGroup {
  title: string;
  names: string[];
}

/**
 * The sections of a picker menu, at most `max` names in all (section by section), empty sections dropped.
 * `first` = names put at the top of the first section (e.g. the other speakers of the meeting, labels included).
 */
export function menuGroups(r: RankedPeople, o: { first?: readonly string[]; max: number }): PersonGroup[] {
  const first = o.first ?? [];
  const low = new Set(first.map(personKeyOf));
  const groups: PersonGroup[] = [
    { title: '이 회의', names: [...first, ...r.inMeeting.filter((n) => !low.has(personKeyOf(n)))] },
    { title: '자주', names: r.frequent },
    { title: '전체', names: r.rest },
  ];
  let room = o.max;
  const out: PersonGroup[] = [];
  for (const g of groups) {
    const names = g.names.slice(0, Math.max(0, room));
    room -= names.length;
    if (names.length > 0) out.push({ title: g.title, names });
  }
  return out;
}

let memo: { rows: readonly MeetingRow[]; project: string | null; path: string; day: string; usage: Map<string, PersonScore> } | null = null;

/**
 * `personUsage` over the meeting index rows. Cached for the session: the index hands out a new rows array whenever a
 * meeting changed, which drops the cache (also dropped when the project, the meeting or the day differ).
 */
export function usageFromRows(rows: readonly MeetingRow[], o: { now: Date; project: string | null; excludePath: string }): Map<string, PersonScore> {
  const day = `${o.now.getFullYear()}-${o.now.getMonth()}-${o.now.getDate()}`;
  if (memo && memo.rows === rows && memo.project === o.project && memo.path === o.excludePath && memo.day === day) return memo.usage;
  const usage = personUsage(
    rows.map((r) => ({ path: r.path, date: r.date, project: r.project, people: r.attendeesInferred ? [] : r.attendees })),
    o,
  );
  memo = { rows, project: o.project, path: o.excludePath, day, usage };
  return usage;
}

/** "화자 3" when "화자 1" / "화자 2" exist (prefix style of the existing generic labels kept); "화자 1" when none. */
export function newSpeakerLabel(labels: readonly string[]): string {
  let max = 0;
  let style: { prefix: string } | null = null;
  for (const l of labels) {
    const m = /^(.*?)(\d+)$/.exec(l.trim());
    if (!m || !isUnnamedLabel(l)) continue;
    style ??= { prefix: m[1] };
    max = Math.max(max, Number(m[2]));
  }
  return `${style?.prefix ?? '화자 '}${max + 1}`;
}
