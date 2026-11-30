/**
 * Guards for free-text fields that an LLM fills in (person names, due dates). Pure; shared by the summary
 * mapping (src/llm) and the advice change mapping (src/share).
 */

const NULL_LIKE_NAMES: ReadonlySet<string> = new Set(['null', 'none', 'n/a', 'tbd', '없음', '미정', '미지정', '-']);

/** Trimmed name, or null when empty or a "no value" placeholder the model wrote as text (e.g. "null", "미정"). */
export function cleanPersonName(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null;
  const t = name.trim();
  if (t === '' || NULL_LIKE_NAMES.has(t.toLowerCase())) return null;
  return t;
}

const DATE_MENTION_RE =
  /(?<!\d)(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})\s*월\s*(\d{1,2})\s*일|(\d{1,2})[/-](\d{1,2})(?![\d/-])|(\d{1,2})\s*일(?!간))/g;
const MARK_AFTER_RE = /까지|이전|마감|기한|\b(?:by|until|due)\b/i;
const MARK_BEFORE_RE = /마감|기한|\b(?:by|until|due)\b/i;
const MARK_WINDOW = 12;

/**
 * Conservative guard against invented deadlines: when the task text itself mentions the `due` date (as `22일`,
 * `12월 22일`, `12/22`, `12-22` or the ISO form) and none of the mentions is marked as a deadline (까지/이전/마감/
 * 기한/by/until/due right after, or the last three right before it), the date is most likely the OBJECT of the
 * task (e.g. "ask to move the report to the 22nd"). Then `due` is dropped and `warning` explains why.
 * A real deadline may be dropped; an invented one is never kept.
 */
export function guardDueAgainstTask(task: string, due: string | null): { due: string | null; warning: string | null } {
  if (due === null) return { due, warning: null };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
  if (!m) return { due, warning: null };
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let mentioned = false;
  for (const x of task.matchAll(DATE_MENTION_RE)) {
    let y: number | null = null;
    let mo: number | null = null;
    let d: number;
    if (x[1] !== undefined) [y, mo, d] = [Number(x[1]), Number(x[2]), Number(x[3])];
    else if (x[4] !== undefined) [mo, d] = [Number(x[4]), Number(x[5])];
    else if (x[6] !== undefined) [mo, d] = [Number(x[6]), Number(x[7])];
    else d = Number(x[8]);
    if (d !== day || (mo !== null && mo !== month) || (y !== null && y !== year)) continue;
    mentioned = true;
    const start = x.index ?? 0;
    const end = start + x[0].length;
    const after = task.slice(end, end + MARK_WINDOW);
    const before = task.slice(Math.max(0, start - MARK_WINDOW), start);
    if (MARK_AFTER_RE.test(after) || MARK_BEFORE_RE.test(before)) return { due, warning: null };
  }
  if (!mentioned) return { due, warning: null };
  const t = Array.from(task.replace(/\s+/g, ' ').trim());
  const shown = t.length > 30 ? t.slice(0, 30).join('') + '…' : t.join('');
  return { due: null, warning: `기한으로 보기 어려운 날짜를 제외함: ${due} (${shown})` };
}
