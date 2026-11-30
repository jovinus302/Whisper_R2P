import type { Utterance } from '../types';

const TS = String.raw`\d{1,3}:\d{2}(?::\d{2})?`;
/** Bracketed timestamp, optionally a range; capture group 1 = the start. */
const TS_BR = String.raw`[\[(]\s*(${TS})(?:\s*[-–~]\s*${TS})?\s*[\])]`;
const SPK_NUM = String.raw`((?:화자|참석자|발화자|Speaker|SPEAKER)[\s_]?\d+)`;
const GENERIC = String.raw`([^\s:：\[\]()]{1,20}(?:\s[^\s:：\[\]()]{1,6})?)`;

const RE_TS_ONLY = new RegExp(String.raw`^(?:${TS_BR}|(${TS}))$`);
const RE_HEADER_SPK_TS = new RegExp(String.raw`^${SPK_NUM}\s*(?:${TS_BR}|(${TS}))\s*[:：]?$`);
const RE_HEADER_NAME_TS = new RegExp(String.raw`^([^\s:：\[\]()/]{1,20}(?:\s[^\s:：\[\]()/]{1,12})?)\s*/\s*(${TS})$`);
const RE_HEADER_SPK = new RegExp(String.raw`^${SPK_NUM}\s*[:：]?$`);
const RE_A = new RegExp(String.raw`^${TS_BR}\s*${SPK_NUM}\s*[:：]?\s*(.*)$`);
const RE_A2 = new RegExp(String.raw`^${TS_BR}\s*${GENERIC}\s*[:：]\s*(.*)$`);
const RE_B = new RegExp(String.raw`^${SPK_NUM}\s*${TS_BR}\s*[:：]?\s*(.*)$`);
const RE_B2 = new RegExp(String.raw`^${SPK_NUM}\s*[:：]\s*${TS_BR}\s*(.*)$`);
const RE_C = new RegExp(String.raw`^${TS_BR}\s*(.*)$`);
const RE_D = new RegExp(String.raw`^${SPK_NUM}\s*[:：]\s*(.*)$`);
const RE_TRAILING_TS = new RegExp(String.raw`^(.*?)\s*${TS_BR}$`);
/** Several `[ts] 화자N` markers glued on one physical line. */
const RE_INLINE_SPLIT = new RegExp(
  String.raw`(?=[\[(]\s*${TS}\s*[\])]\s*\**\s*(?:화자|Speaker|SPEAKER)[\s_]?\d+|\[\s*${TS}\s+(?:화자|Speaker|SPEAKER)[\s_]?\d+\s*[:：])`,
);
/** Malformed header with a missing closing bracket: "[05:41 화자6: text". */
const RE_A3 = new RegExp(String.raw`^\[\s*(${TS})\s+${SPK_NUM}\s*[:：]\s*(.*)$`);

/** Unclosed bracket plus a partial timestamp at the very end of a line (truncated reply). */
const RE_DANGLING_TS = /(?:^|\s)[\[(]\s*\d{0,3}(?::\d{0,2}(?::\d{0,2})?)?\s*$/;

/** "01:02" -> 62, "1:02:03" -> 3723. */
export function parseTimestamp(s: string): number {
  const p = s.split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

export function normalizeSpeaker(s: string): string {
  const m = s.match(/^(?:화자|참석자|발화자|Speaker|SPEAKER)[\s_]?(\d+)$/);
  if (!m) return s.trim();
  const prefix = s.startsWith('참석자') ? '참석자' : s.startsWith('발화자') ? '발화자' : '화자';
  return `${prefix}${m[1]}`;
}

interface Draft {
  startSec: number;
  speaker: string | null;
  text: string;
  /** No timestamp seen yet (start inherited from the previous utterance). */
  noTs: boolean;
}

/**
 * Tolerant parser for the model's line format. Primary form `[mm:ss] 화자N: text`; also `[hh:mm:ss]`, speaker first,
 * timestamp after the turn, missing speaker, markdown bold, code fences, header-style blocks and continuation lines.
 * Lines that match nothing are appended to the previous utterance instead of being dropped.
 */
export function parseTranscriptLines(raw: string): Utterance[] {
  return parseLines(raw).utterances;
}

/** Same as `parseTranscriptLines`; `structured` is false when no line carried a timestamp or speaker marker (prose). */
function parseLines(raw: string): { utterances: Utterance[]; structured: boolean } {
  const out: Draft[] = [];
  let structured = false;
  let pendingTs: number | null = null;

  const startNew = (ts: number | null, speaker: string | null, text: string) => {
    const prev = out[out.length - 1];
    const effTs = ts ?? pendingTs;
    pendingTs = null;
    out.push({
      startSec: effTs ?? prev?.startSec ?? 0,
      speaker,
      text: text.trim(),
      noTs: effTs === null,
    });
  };
  const appendText = (text: string) => {
    const t = text.trim();
    if (!t) return;
    const last = out[out.length - 1];
    if (!last) {
      startNew(null, null, t);
      return;
    }
    last.text = last.text ? `${last.text} ${t}` : t;
  };
  /** Handles a trailing "[mm:ss]" on the text of the current line. Returns the text without it. */
  const takeTrailingTs = (text: string): { text: string; ts: number | null } => {
    const m = text.match(RE_TRAILING_TS);
    if (m && m[1].trim().length > 0) return { text: m[1], ts: parseTimestamp(m[2]) };
    return { text, ts: null };
  };

  const lines: string[] = [];
  for (const physical of raw.split(/\r?\n/)) {
    if (/^\s*```/.test(physical)) continue;
    for (const piece of physical.split(RE_INLINE_SPLIT)) lines.push(piece);
  }

  for (let line of lines) {
    line = line.replace(/\*\*/g, '').replace(/^\s*(?:[-*•>]|#{1,6})\s+/, '').trim();
    if (!line) continue;
    // A reply cut off inside a timestamp ("[05:" / "화자1: 말 [05:4"): drop the dangling fragment.
    line = line.replace(RE_DANGLING_TS, '').trim();
    if (!line) continue;

    let m: RegExpMatchArray | null;
    if ((m = line.match(RE_TS_ONLY))) {
      structured = true;
      const ts = parseTimestamp(m[1] ?? m[2]);
      const last = out[out.length - 1];
      if (last && last.noTs) {
        last.startSec = ts;
        last.noTs = false;
      } else {
        pendingTs = ts;
      }
      continue;
    }
    if ((m = line.match(RE_HEADER_SPK_TS))) {
      structured = true;
      startNew(parseTimestamp(m[2] ?? m[3]), normalizeSpeaker(m[1]), '');
      continue;
    }
    if ((m = line.match(RE_HEADER_NAME_TS))) {
      structured = true;
      startNew(parseTimestamp(m[2]), m[1].trim(), '');
      continue;
    }
    if ((m = line.match(RE_HEADER_SPK))) {
      structured = true;
      startNew(null, normalizeSpeaker(m[1]), '');
      continue;
    }
    if ((m = line.match(RE_A))) {
      structured = true;
      startNew(parseTimestamp(m[1]), normalizeSpeaker(m[2]), m[3]);
      continue;
    }
    if ((m = line.match(RE_A3))) {
      structured = true;
      startNew(parseTimestamp(m[1]), normalizeSpeaker(m[2]), m[3]);
      continue;
    }
    if ((m = line.match(RE_A2))) {
      structured = true;
      startNew(parseTimestamp(m[1]), m[2].trim(), m[3]);
      continue;
    }
    if ((m = line.match(RE_B))) {
      structured = true;
      startNew(parseTimestamp(m[2]), normalizeSpeaker(m[1]), m[3]);
      continue;
    }
    if ((m = line.match(RE_B2))) {
      structured = true;
      startNew(parseTimestamp(m[2]), normalizeSpeaker(m[1]), m[3]);
      continue;
    }
    if ((m = line.match(RE_C))) {
      structured = true;
      startNew(parseTimestamp(m[1]), null, m[2]);
      continue;
    }
    if ((m = line.match(RE_D))) {
      structured = true;
      const { text, ts } = takeTrailingTs(m[2]);
      startNew(ts, normalizeSpeaker(m[1]), text);
      continue;
    }
    // Continuation (possibly with a trailing timestamp that belongs to the current turn).
    const { text, ts } = takeTrailingTs(line);
    const last = out[out.length - 1];
    if (ts !== null && last && last.noTs) {
      last.startSec = ts;
      last.noTs = false;
    }
    if (pendingTs !== null && (!last || !last.text)) {
      if (last && !last.text) {
        last.startSec = pendingTs;
        last.noTs = false;
        pendingTs = null;
        appendText(text);
      } else {
        startNew(null, null, text);
      }
      continue;
    }
    if (pendingTs !== null) {
      startNew(null, null, text);
      continue;
    }
    appendText(ts !== null ? text : line);
  }

  const utterances = out.filter((d) => d.text.length > 0).map((d) => ({ startSec: d.startSec, speaker: d.speaker, text: d.text.replace(/\s+/g, ' ') }));
  return { utterances, structured };
}

export interface ParsedReply {
  utterances: Utterance[];
  /** Roster lines of the trailer, normalised to `화자N — description`. Empty when the model gave none. */
  roster: string[];
  /** False when the reply was prose: no line had a timestamp or speaker marker and it was not JSON. */
  structured: boolean;
}

const RE_ROSTER_MARK = /^[\s\W_]*(?:ROSTER|SPEAKERS?|화자\s*(?:목록|명단|정보))[\s\W_]*$/i;

/** Splits a model reply into the transcript body and the roster trailer, and parses both. */
export function parseSegmentReply(raw: string): ParsedReply {
  const json = parseJsonReply(raw);
  if (json) return { utterances: json, roster: [], structured: true };
  const lines = raw.split(/\r?\n/);
  let cut = -1;
  for (let i = 0; i < lines.length; i++) {
    if (RE_ROSTER_MARK.test(lines[i].replace(/\*\*/g, ''))) {
      cut = i;
      break;
    }
  }
  const body = cut >= 0 ? lines.slice(0, cut).join('\n') : raw;
  const roster = cut >= 0 ? parseRoster(lines.slice(cut + 1).join('\n')) : [];
  const body2 = parseLines(body);
  return { utterances: body2.utterances, roster, structured: body2.structured || cut >= 0 };
}

const JSON_LIST_KEYS = ['utterances', 'segments', 'transcript', 'lines', 'turns', 'results'];

function jsonStart(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === 'string') {
    const m = v.match(new RegExp(String.raw`^\s*[\[(]?\s*(${TS})`));
    if (m) return parseTimestamp(m[1]);
    if (/^\s*\d+(?:\.\d+)?\s*$/.test(v)) return Number(v);
  }
  return null;
}

/** JSON instead of lines: an array (or an object holding one) of {speaker, start, text}. Null when the reply is not that. */
function parseJsonReply(raw: string): Utterance[] | null {
  const t = raw.replace(/^\s*```[a-zA-Z]*\s*\r?\n?/, '').replace(/\r?\n?\s*```\s*$/, '').trim();
  if (!/^[\[{]/.test(t)) return null;
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    return null;
  }
  let list: unknown = v;
  if (v && typeof v === 'object' && !Array.isArray(v)) list = JSON_LIST_KEYS.map((k) => (v as Record<string, unknown>)[k]).find(Array.isArray);
  if (!Array.isArray(list) || list.length === 0) return null;
  const out: Utterance[] = [];
  let prev = 0;
  for (const it of list) {
    if (!it || typeof it !== 'object') return null;
    const o = it as Record<string, unknown>;
    const text = [o.text, o.content, o.utterance].find((x) => typeof x === 'string') as string | undefined;
    if (text === undefined) return null;
    const spk = o.speaker ?? o.spk ?? o.label;
    const speaker = typeof spk === 'number' ? `화자${spk}` : typeof spk === 'string' && spk.trim() ? normalizeSpeaker(spk.trim()) : null;
    const start = [o.start, o.startSec, o.start_time, o.timestamp, o.time].map(jsonStart).find((x) => x !== null) ?? prev;
    prev = start;
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean) out.push({ startSec: start, speaker, text: clean });
  }
  return out;
}

function parseRoster(text: string): string[] {
  const out: string[] = [];
  for (const l of text.split(/\r?\n/)) {
    if (/^\s*```/.test(l)) continue;
    const m = l.replace(/\*\*/g, '').match(/^[\s\-*•]*((?:화자|Speaker|SPEAKER)[\s_]?\d+)\s*(?:[—–\-:：|]+\s*)?(.*)$/);
    if (!m) continue;
    const label = normalizeSpeaker(m[1]);
    const desc = m[2].trim();
    out.push(desc ? `${label} — ${desc}` : label);
  }
  return out;
}
