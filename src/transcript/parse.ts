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
  const out: Draft[] = [];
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

    let m: RegExpMatchArray | null;
    if ((m = line.match(RE_TS_ONLY))) {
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
      startNew(parseTimestamp(m[2] ?? m[3]), normalizeSpeaker(m[1]), '');
      continue;
    }
    if ((m = line.match(RE_HEADER_NAME_TS))) {
      startNew(parseTimestamp(m[2]), m[1].trim(), '');
      continue;
    }
    if ((m = line.match(RE_HEADER_SPK))) {
      startNew(null, normalizeSpeaker(m[1]), '');
      continue;
    }
    if ((m = line.match(RE_A))) {
      startNew(parseTimestamp(m[1]), normalizeSpeaker(m[2]), m[3]);
      continue;
    }
    if ((m = line.match(RE_A3))) {
      startNew(parseTimestamp(m[1]), normalizeSpeaker(m[2]), m[3]);
      continue;
    }
    if ((m = line.match(RE_A2))) {
      startNew(parseTimestamp(m[1]), m[2].trim(), m[3]);
      continue;
    }
    if ((m = line.match(RE_B))) {
      startNew(parseTimestamp(m[2]), normalizeSpeaker(m[1]), m[3]);
      continue;
    }
    if ((m = line.match(RE_B2))) {
      startNew(parseTimestamp(m[2]), normalizeSpeaker(m[1]), m[3]);
      continue;
    }
    if ((m = line.match(RE_C))) {
      startNew(parseTimestamp(m[1]), null, m[2]);
      continue;
    }
    if ((m = line.match(RE_D))) {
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

  return out.filter((d) => d.text.length > 0).map((d) => ({ startSec: d.startSec, speaker: d.speaker, text: d.text.replace(/\s+/g, ' ') }));
}

export interface ParsedReply {
  utterances: Utterance[];
  /** Roster lines of the trailer, normalised to `화자N — description`. Empty when the model gave none. */
  roster: string[];
}

const RE_ROSTER_MARK = /^[\s\W_]*(?:ROSTER|SPEAKERS?|화자\s*(?:목록|명단|정보))[\s\W_]*$/i;

/** Splits a model reply into the transcript body and the roster trailer, and parses both. */
export function parseSegmentReply(raw: string): ParsedReply {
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
  return { utterances: parseTranscriptLines(body), roster };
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
