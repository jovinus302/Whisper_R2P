/** Meeting note names start with `YYYY-MM-DD HHmm ` (the time part may be missing in older notes). */
const NAME_RE = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{4})(?!\d))?/;

export interface MeetingStamp {
  date: string;
  /** 'HHmm' or null when the name carries no time part */
  time: string | null;
}

/** Date and optional start time of a meeting note name (wikilink brackets tolerated); null when no date prefix. */
export function meetingStamp(name: string | null | undefined): MeetingStamp | null {
  const m = NAME_RE.exec((name ?? '').trim().replace(/^\[\[/, ''));
  return m ? { date: m[1], time: m[2] ?? null } : null;
}

/**
 * True when meeting `a` took place strictly after meeting `b`. Dates decide first; on the same day the `HHmm` start
 * decides when BOTH names carry one, otherwise the two count as the same moment (not later). Unparseable -> false.
 */
export function isLaterMeeting(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = meetingStamp(a);
  const sb = meetingStamp(b);
  if (!sa || !sb) return false;
  if (sa.date !== sb.date) return sa.date > sb.date;
  if (sa.time !== null && sb.time !== null) return sa.time > sb.time;
  return false;
}

/** The latest of the given meeting names (ties keep the first); null when none is parseable. */
export function latestMeetingName(names: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const n of names) {
    if (!n || !meetingStamp(n)) continue;
    if (best === null || isLaterMeeting(n, best)) best = n;
  }
  return best;
}
