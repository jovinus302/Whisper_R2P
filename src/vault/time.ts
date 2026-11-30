const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** 3725.9 -> '01:02:05'. Floors, clamps negatives to 0, hours at least 2 digits. */
export function formatHms(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Accepts 'hh:mm:ss', 'h:mm:ss' and 'mm:ss' (minutes may exceed 59 in the 2-part form). */
export function parseHms(text: string): number | null {
  const t = text.trim();
  let m = /^(\d{1,3}):([0-5]\d):([0-5]\d)$/.exec(t);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  m = /^(\d{1,3}):([0-5]\d)$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return null;
}

/** Local 'YYYY-MM-DD'. */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local 'YYYY-MM-DDTHH:mm:ss'. */
export function localDateTime(d: Date): string {
  return `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Local 'YYYYMMDDHHmmss'. */
export function compactDateTime(d: Date): string {
  return localDateTime(d).replace(/[-:T]/g, '');
}

/** '2026-11-30' -> '20261130'. */
export function compactDate(isoDate: string): string {
  return isoDate.replace(/-/g, '');
}

export function isIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
}

function toLocalDate(isoDate: string): Date {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(isoDate: string, days: number): string {
  const d = toLocalDate(isoDate);
  d.setDate(d.getDate() + days);
  return localDate(d);
}

/** Whole days from `fromIso` to `toIso` (positive when toIso is later). DST-safe via rounding. */
export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((toLocalDate(toIso).getTime() - toLocalDate(fromIso).getTime()) / 86400000);
}

/** '2026-11-30' -> '월'. */
export function weekdayKo(isoDate: string): string {
  return ['일', '월', '화', '수', '목', '금', '토'][toLocalDate(isoDate).getDay()];
}
