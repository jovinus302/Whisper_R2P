const NAME_RE = /(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[ _T-]?(\d{2})[-_.:]?(\d{2})(?:[-_.:]?(\d{2}))?/;

/** Matches e.g. '20251130_143005', '2025-11-30 14.30.05', '녹음 2025_11_30_14_30' (local time); null if none or invalid. */
export function dateFromFileName(name: string): Date | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const date = new Date(y, mo - 1, d, h, mi, 0, 0);
  // Reject dates that rolled over (e.g. 02-31).
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d ? date : null;
}

/**
 * Meeting start for a recording: a date-time in the file name wins; otherwise the file's last-modified time (which is
 * when the recording ENDED) minus its length; without a length, the last-modified time itself. Rounded to the minute.
 */
export function startTimeFromFile(name: string, lastModified: number, durationSec: number | null): Date {
  const fromName = dateFromFileName(name);
  if (fromName) return fromName;
  const ms = durationSec !== null && Number.isFinite(durationSec) && durationSec > 0 ? lastModified - durationSec * 1000 : lastModified;
  const d = new Date(Math.round(ms / 60000) * 60000);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}
