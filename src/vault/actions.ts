/** Action-line grammar (Obsidian Tasks compatible), block-id scheme and action list codec. */
import { SPEAKER_LABEL_RE } from './model';
import type { ActionItem } from './model';
import { unwikilink } from './paths';
import { formatHms, parseHms } from './time';

export interface ActionRenderOptions {
  withTimestamps: boolean;
  withProvenance: boolean;
}

export function shouldLinkOwner(owner: string): boolean {
  return !SPEAKER_LABEL_RE.test(owner.trim());
}

function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ').trim();
}

export function renderActionLine(item: ActionItem, opts: ActionRenderOptions): string {
  let line = `- [${item.done ? 'x' : ' '}] ${oneLine(item.task).split(' — ').join(' - ')}`;
  if (opts.withTimestamps && item.timestamps.length > 0) {
    line += ` (${item.timestamps.map(formatHms).join(', ')})`;
  }
  if (item.owner !== null && item.owner.trim() !== '') {
    const owner = oneLine(item.owner).split(' — ').join(' - ');
    line += ` — ${shouldLinkOwner(owner) ? `[[${owner}]]` : owner}`;
    if (item.ownerInferred) line += ' (추정)';
  }
  if (opts.withProvenance && item.sourceNote !== null) {
    line += ` (출처 [[${item.sourceNote}]]`;
    if (item.resolvedIn !== null) line += `, 해결 [[${item.resolvedIn}]]`;
    line += ')';
  }
  if (item.due !== null) line += ` 📅 ${item.due}`;
  if (item.done && item.doneDate !== null) line += ` ✅ ${item.doneDate}`;
  line += ` ^${item.id}`;
  return line;
}

export function newAction(partial: Pick<ActionItem, 'task'> & Partial<ActionItem>): ActionItem {
  return {
    id: '',
    owner: null,
    ownerInferred: false,
    due: null,
    done: false,
    doneDate: null,
    timestamps: [],
    sourceNote: null,
    resolvedIn: null,
    history: [],
    ...partial,
  };
}

export function parseActionLine(line: string): ActionItem | null {
  let rest = line.replace(/\r$/, '');
  const head = /^- \[( |x|X)\] /.exec(rest);
  if (!head) return null;
  const idm = / \^([A-Za-z0-9-]+)$/.exec(rest);
  if (!idm) return null;
  rest = rest.slice(head[0].length, rest.length - idm[0].length);

  let doneDate: string | null = null;
  const dn = / ✅ (\d{4}-\d{2}-\d{2})$/.exec(rest);
  if (dn) {
    doneDate = dn[1];
    rest = rest.slice(0, rest.length - dn[0].length);
  }
  let due: string | null = null;
  const du = / 📅 (\d{4}-\d{2}-\d{2})$/.exec(rest);
  if (du) {
    due = du[1];
    rest = rest.slice(0, rest.length - du[0].length);
  }
  let sourceNote: string | null = null;
  let resolvedIn: string | null = null;
  const pv = / \(출처 \[\[([^\]]+)\]\](?:, 해결 \[\[([^\]]+)\]\])?\)$/.exec(rest);
  if (pv) {
    sourceNote = pv[1];
    resolvedIn = pv[2] ?? null;
    rest = rest.slice(0, rest.length - pv[0].length);
  }
  let owner: string | null = null;
  let ownerInferred = false;
  const ow = / — (\[\[[^\]]+\]\]|[^—()[\]]+?)( \(추정\))?$/.exec(rest);
  if (ow) {
    owner = ow[1].startsWith('[[') ? unwikilink(ow[1]) : ow[1].trim();
    ownerInferred = ow[2] !== undefined;
    rest = rest.slice(0, rest.length - ow[0].length);
  }
  let timestamps: number[] = [];
  const ts = / \((\d{2,3}:\d{2}:\d{2}(?:, \d{2,3}:\d{2}:\d{2})*)\)$/.exec(rest);
  if (ts) {
    timestamps = ts[1]
      .split(', ')
      .map((t) => parseHms(t))
      .filter((n): n is number => n !== null);
    rest = rest.slice(0, rest.length - ts[0].length);
  }
  return {
    id: idm[1],
    task: rest,
    owner,
    ownerInferred,
    due,
    done: head[1] !== ' ',
    doneDate,
    timestamps,
    sourceNote,
    resolvedIn,
    history: [],
  };
}

export type ActionListLine = { kind: 'item'; item: ActionItem } | { kind: 'raw'; line: string };

export function parseActionList(blockContent: string): ActionListLine[] {
  const out: ActionListLine[] = [];
  if (blockContent === '') return out;
  for (const rawLine of blockContent.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const item = parseActionLine(line);
    if (item) {
      out.push({ kind: 'item', item });
      continue;
    }
    const sub = /^(?: {2,}|\t)- (.*)$/.exec(line);
    const last = out[out.length - 1];
    if (sub && last && last.kind === 'item') {
      last.item.history.push(sub[1]);
      continue;
    }
    out.push({ kind: 'raw', line });
  }
  return out;
}

export function renderActionList(lines: ActionListLine[], opts: ActionRenderOptions): string {
  const out: string[] = [];
  for (const l of lines) {
    if (l.kind === 'raw') {
      out.push(l.line);
      continue;
    }
    out.push(renderActionLine(l.item, opts));
    for (const h of l.item.history) out.push(`    - ${oneLine(h)}`);
  }
  return out.join('\n');
}

/** 'a-YYYYMMDD-HHmm' (HHmm = 0000 without a time), plus '-k<k>' for a ' (k)' collision suffix. */
export function actionIdPrefix(meetingName: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{4}))?(?: |$)/.exec(meetingName);
  const ymd = m ? `${m[1]}${m[2]}${m[3]}` : '00000000';
  const hhmm = m && m[4] ? m[4] : '0000';
  const k = /\((\d+)\)$/.exec(meetingName);
  const kk = k && Number(k[1]) >= 2 ? `-k${k[1]}` : '';
  return `a-${ymd}-${hhmm}${kk}`;
}

/** Highest N of '^<prefix>-N' in text, 0 if none. */
export function maxActionIndex(text: string, prefix: string): number {
  const re = new RegExp(`\\^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)(?![A-Za-z0-9-])`, 'g');
  let max = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) max = Math.max(max, Number(m[1]));
  return max;
}
