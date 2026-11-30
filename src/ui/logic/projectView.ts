import type { ActionItem, DecisionLogEntry } from '../../vault';

export interface DecisionGroup {
  month: string;
  label: string;
  items: DecisionLogEntry[];
}

/** Groups newest-first decisions by month ('2026년 11월'); keeps the incoming order. Entries without a valid date go last. */
export function groupDecisionsByMonth(newestFirst: DecisionLogEntry[]): DecisionGroup[] {
  const groups: DecisionGroup[] = [];
  const undated: DecisionLogEntry[] = [];
  for (const d of newestFirst) {
    const m = /^(\d{4})-(\d{2})/.exec(d.date);
    if (!m) {
      undated.push(d);
      continue;
    }
    const month = `${m[1]}-${m[2]}`;
    let g = groups.find((x) => x.month === month);
    if (!g) {
      g = { month, label: `${m[1]}년 ${Number(m[2])}월`, items: [] };
      groups.push(g);
    }
    g.items.push(d);
  }
  if (undated.length > 0) groups.push({ month: '', label: '날짜 없음', items: undated });
  return groups;
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** overdue: due < today; dueSoon: due within the next 7 days (inclusive); rest: no date or later. Block order is kept. */
export function actionGroups(open: ActionItem[], today: string): { overdue: ActionItem[]; dueSoon: ActionItem[]; rest: ActionItem[] } {
  const limit = /^\d{4}-\d{2}-\d{2}$/.test(today) ? addDays(today, 7) : today;
  const out = { overdue: [] as ActionItem[], dueSoon: [] as ActionItem[], rest: [] as ActionItem[] };
  for (const a of open) {
    if (a.due !== null && a.due < today) out.overdue.push(a);
    else if (a.due !== null && a.due <= limit) out.dueSoon.push(a);
    else out.rest.push(a);
  }
  return out;
}

/** Splits on blank lines; '' -> []. */
export function stateParagraphs(state: string): string[] {
  return state
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
}

export function packCopiedText(chars: number): string {
  return `맥락 팩을 복사했습니다 (${chars.toLocaleString('en-US')}자). ChatGPT/Claude 대화 첫머리에 붙여넣으세요.`;
}

/** Short size hint for the copy button: '약 12.3k자'. */
export function packSizeHint(chars: number): string {
  return chars >= 1000 ? `약 ${(chars / 1000).toFixed(1)}k자` : `${chars}자`;
}
