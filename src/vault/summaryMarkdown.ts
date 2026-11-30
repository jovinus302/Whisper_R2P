/** Canonical summary: normalisation, rendering of the structured body and parsing it back. */
import { parseActionLine, renderActionLine } from './actions';
import type { MeetingSummary } from './model';
import { formatHms, isIsoDate, parseHms } from './time';

export const CANONICAL_HEADINGS = {
  summary: '요약',
  clarifications: '해석 주의',
  decisions: '결정사항',
  actions: '액션 아이템',
  topics: '논의 내용',
  openQuestions: '미결 질문',
  followUps: '후속 / 다음 회의',
  corrections: '전사 보정',
} as const;

const NONE = '없음';
const TS_RE = / \((\d{2,3}:\d{2}:\d{2}(?:, \d{2,3}:\d{2}:\d{2})*)\)$/;
const SP_RE = /^\*\*([^*]+)\*\*: /;
const CLARIFY_RE = /^"(.*)"가 아니라 "(.*)"$/;
const CORRECTION_RE = /^"(.*)" → "(.*)"(?: — (.*))?$/;

export function emptySummary(): MeetingSummary {
  return {
    summary: [],
    clarifications: [],
    decisions: [],
    actionItems: [],
    topics: [],
    openQuestions: [],
    followUps: [],
    corrections: [],
    attendeesDetected: [],
    newPeople: [],
    newProject: null,
  };
}

export function formatTimestamps(ts: number[]): string {
  return ts.length === 0 ? '' : ` (${ts.map(formatHms).join(', ')})`;
}

// ---------------------------------------------------------------- normalisation

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** Strip trailing timestamp groups; returns the cleaned text and the parsed seconds. */
function splitTrailingTs(text: string): { text: string; ts: number[] } {
  let t = text;
  const ts: number[] = [];
  for (;;) {
    const m = TS_RE.exec(t);
    if (!m) break;
    for (const part of m[1].split(', ')) {
      const sec = parseHms(part);
      if (sec !== null) ts.push(sec);
    }
    t = t.slice(0, t.length - m[0].length).trimEnd();
  }
  return { text: t, ts };
}

/** Item text: single line, no leading '**x**: ' / '*', no trailing timestamp groups. */
function cleanItem(raw: string): { text: string; ts: number[] } {
  let t = collapse(raw);
  const ts: number[] = [];
  for (let guard = 0; guard < 10; guard++) {
    const before = t;
    t = t.replace(SP_RE, '');
    t = t.replace(/^\*+\s*/, '');
    const r = splitTrailingTs(t);
    t = r.text;
    ts.push(...r.ts);
    t = t.trim();
    if (t === before) break;
  }
  return { text: t, ts };
}

function cleanQuoted(raw: string): string {
  return collapse(raw).split('"').join("'");
}

function cleanName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const t = collapse(raw.replace(/\*/g, ''));
  return t === '' ? null : t;
}

function normTimestamps(ts: number[], extra: number[] = []): number[] {
  const set = new Set<number>();
  for (const n of [...ts, ...extra]) {
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) set.add(Math.round(n));
  }
  return [...set].sort((a, b) => a - b);
}

function isNone(t: string): boolean {
  return t === '' || t === NONE;
}

function plainList(items: string[]): string[] {
  const out: string[] = [];
  for (const raw of items) {
    const t = cleanItem(String(raw)).text;
    if (!isNone(t)) out.push(t);
  }
  return out;
}

export function normalizeSummary(s: MeetingSummary): MeetingSummary {
  const clarifications: MeetingSummary['clarifications'] = [];
  for (const c of s.clarifications) {
    const notThis = cleanQuoted(c.notThis);
    const butThis = cleanQuoted(c.butThis);
    if (notThis === '' || butThis === '') continue;
    clarifications.push({ speaker: cleanName(c.speaker), notThis, butThis, timestamps: normTimestamps(c.timestamps) });
  }

  const decisions: MeetingSummary['decisions'] = [];
  for (const d of s.decisions) {
    const r = cleanItem(d.text);
    if (isNone(r.text)) continue;
    decisions.push({ text: r.text, decidedBy: cleanName(d.decidedBy), timestamps: normTimestamps(d.timestamps, r.ts) });
  }

  const actionItems: MeetingSummary['actionItems'] = [];
  for (const a of s.actionItems) {
    const r = cleanItem(a.task);
    const task = r.text.split(' — ').join(' - ');
    if (isNone(task)) continue;
    let ownerInferred = a.ownerInferred;
    let owner: string | null = null;
    if (a.owner !== null && a.owner !== undefined) {
      let o = collapse(a.owner.replace(/[*|[\]]/g, ' '));
      const inf = /\s*\(추정\)$/.exec(o);
      if (inf) {
        o = o.slice(0, o.length - inf[0].length).trim();
        ownerInferred = true;
      }
      o = collapse(o.split(' — ').join(' - ').replace(/[()]/g, ' '));
      owner = o === '' ? null : o;
    }
    if (owner === null) ownerInferred = false;
    actionItems.push({
      ...a,
      task,
      owner,
      ownerInferred,
      due: a.due !== null && isIsoDate(a.due) ? a.due : null,
      doneDate: a.done && a.doneDate !== null && isIsoDate(a.doneDate) ? a.doneDate : null,
      timestamps: normTimestamps(a.timestamps, r.ts),
    });
  }

  const topics: MeetingSummary['topics'] = [];
  for (const t of s.topics) {
    const tr = cleanItem(t.title);
    const points: MeetingSummary['topics'][number]['points'] = [];
    for (const p of t.points) {
      const pr = cleanItem(p.text);
      if (isNone(pr.text)) continue;
      points.push({ speaker: cleanName(p.speaker), text: pr.text, timestamps: normTimestamps(p.timestamps, pr.ts) });
    }
    const title = isNone(tr.text) ? (points.length > 0 ? '(제목 없음)' : '') : tr.text;
    if (title === '') continue;
    topics.push({ title, timestamps: normTimestamps(t.timestamps, tr.ts), points });
  }

  const corrections: MeetingSummary['corrections'] = [];
  for (const c of s.corrections) {
    const heard = cleanQuoted(c.heard);
    const corrected = cleanQuoted(c.corrected);
    if (heard === '' || corrected === '') continue;
    corrections.push({ heard, corrected, basis: cleanQuoted(c.basis) });
  }

  return {
    summary: plainList(s.summary),
    clarifications,
    decisions,
    actionItems,
    topics,
    openQuestions: plainList(s.openQuestions),
    followUps: plainList(s.followUps),
    corrections,
    attendeesDetected: s.attendeesDetected.map((n) => collapse(n)).filter((n) => n !== ''),
    newPeople: s.newPeople.map((n) => collapse(n)).filter((n) => n !== ''),
    newProject: s.newProject === null ? null : collapse(s.newProject) || null,
  };
}

// ---------------------------------------------------------------- rendering

function bullets(lines: string[]): string {
  return lines.length === 0 ? `- ${NONE}` : lines.map((l) => `- ${l}`).join('\n');
}

function spoken(speaker: string | null, text: string, ts: number[]): string {
  return `${speaker !== null ? `**${speaker}**: ` : ''}${text}${formatTimestamps(ts)}`;
}

/** Input must already be normalised. */
export function renderCanonicalBody(s: MeetingSummary): string {
  const H = CANONICAL_HEADINGS;
  const parts: string[] = [];
  parts.push(`## ${H.summary}\n${bullets(s.summary)}`);
  if (s.clarifications.length > 0) {
    const lines = s.clarifications.map((c) =>
      spoken(c.speaker, `"${c.notThis}"가 아니라 "${c.butThis}"`, c.timestamps),
    );
    parts.push(`## ${H.clarifications}\n${bullets(lines)}`);
  }
  parts.push(`## ${H.decisions}\n${bullets(s.decisions.map((d) => spoken(d.decidedBy, d.text, d.timestamps)))}`);
  parts.push(
    `## ${H.actions}\n${bullets(
      s.actionItems.map((a) => renderActionLine(a, { withTimestamps: true, withProvenance: false }).slice(2)),
    )}`,
  );
  if (s.topics.length === 0) {
    parts.push(`## ${H.topics}\n- ${NONE}`);
  } else {
    const blocks = s.topics.map((t) => {
      const head = `### ${t.title}${formatTimestamps(t.timestamps)}`;
      const pts = t.points.map((p) => `- ${spoken(p.speaker, p.text, p.timestamps)}`);
      return [head, ...pts].join('\n');
    });
    parts.push(`## ${H.topics}\n${blocks.join('\n')}`);
  }
  parts.push(`## ${H.openQuestions}\n${bullets(s.openQuestions)}`);
  parts.push(`## ${H.followUps}\n${bullets(s.followUps)}`);
  if (s.corrections.length > 0) {
    const lines = s.corrections.map((c) => `"${c.heard}" → "${c.corrected}"${c.basis !== '' ? ` — ${c.basis}` : ''}`);
    parts.push(`## ${H.corrections}\n${bullets(lines)}`);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------- parsing

function itemLines(lines: string[]): string[] {
  return lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
}

function parseSpoken(text: string): { speaker: string | null; text: string; ts: number[] } {
  const r = splitTrailingTs(text);
  let t = r.text;
  let speaker: string | null = null;
  const m = SP_RE.exec(t);
  if (m) {
    speaker = m[1];
    t = t.slice(m[0].length);
  }
  return { speaker, text: t, ts: normTimestamps(r.ts) };
}

function dropNone(items: string[]): string[] {
  return items.length === 1 && items[0] === NONE ? [] : items;
}

export function parseCanonicalBody(markdown: string): MeetingSummary | null {
  const H = CANONICAL_HEADINGS;
  const sections = new Map<string, string[]>();
  let cur: string[] | null = null;
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const h = /^## (.*?)\s*$/.exec(raw);
    if (h) {
      if (sections.has(h[1])) return null;
      cur = [];
      sections.set(h[1], cur);
      continue;
    }
    if (cur) cur.push(raw);
  }
  for (const req of [H.summary, H.decisions, H.actions, H.topics, H.openQuestions, H.followUps]) {
    if (!sections.has(req)) return null;
  }
  const get = (h: string): string[] => sections.get(h) ?? [];
  const out = emptySummary();

  out.summary = dropNone(itemLines(get(H.summary)));

  const cl = dropNone(itemLines(get(H.clarifications)));
  for (const line of cl) {
    const p = parseSpoken(line);
    const m = CLARIFY_RE.exec(p.text);
    if (!m) return null;
    out.clarifications.push({ speaker: p.speaker, notThis: m[1], butThis: m[2], timestamps: p.ts });
  }

  for (const line of dropNone(itemLines(get(H.decisions)))) {
    const p = parseSpoken(line);
    if (p.text === '') return null;
    out.decisions.push({ text: p.text, decidedBy: p.speaker, timestamps: p.ts });
  }

  for (const line of dropNone(itemLines(get(H.actions)))) {
    const item = parseActionLine(`- ${line}`);
    if (!item) return null;
    out.actionItems.push(item);
  }

  let topic: MeetingSummary['topics'][number] | null = null;
  for (const raw of get(H.topics)) {
    const t = /^### (.*)$/.exec(raw);
    if (t) {
      const r = splitTrailingTs(t[1].trim());
      topic = { title: r.text, timestamps: normTimestamps(r.ts), points: [] };
      out.topics.push(topic);
      continue;
    }
    if (raw.startsWith('- ')) {
      if (raw === `- ${NONE}` && topic === null) continue;
      if (topic === null) return null;
      const p = parseSpoken(raw.slice(2));
      topic.points.push({ speaker: p.speaker, text: p.text, timestamps: p.ts });
    }
  }

  out.openQuestions = dropNone(itemLines(get(H.openQuestions)));
  out.followUps = dropNone(itemLines(get(H.followUps)));

  for (const line of itemLines(get(H.corrections))) {
    const m = CORRECTION_RE.exec(line);
    if (!m) return null;
    out.corrections.push({ heard: m[1], corrected: m[2], basis: m[3] ?? '' });
  }
  return out;
}
