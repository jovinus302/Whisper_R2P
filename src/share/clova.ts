/**
 * Parser for Clova-Note style text exports (`<speaker> / mm:ss` header, text lines, blank line between turns).
 * Pure; never throws. Malformed input degrades to fewer / coarser utterances plus warnings.
 */
import type { Transcript, Utterance } from '../types';
import { parseHms } from '../vault';

export interface ClovaParseResult {
  transcript: Transcript;
  preamble: string[];
  warnings: string[];
}

const HEADER_RE = /^(.{1,40}?)\s*(?:\/\s*|\s)(\d{1,3}:\d{2}(?::\d{2})?)$/;
const BRACKET_RE = /^\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*([^:：]{1,30}?)\s*[:：]\s*(.*)$/;
const COLON_RE = /^([^\s:：\d][^:：]{0,11}?)\s*[:：]\s+(\S.*)$/;
const SENTENCE_END_RE = /[.?!,]$/;
const LABEL_RE = /^(?:화자|참석자|Speaker|SPEAKER_?)\s?\d+$/i;
const PARTICLE_END_RE = /(?:는|에|까지|부터|쯤)$/;

interface Turn {
  speaker: string;
  startSec: number;
  texts: string[];
}

interface HeaderMatch {
  speaker: string;
  startSec: number;
  usesSlash: boolean;
}

/** Returns the header parts if `line` looks like `<speaker> / <time>` or `<speaker> <time>` (context is checked by the caller). */
function matchHeader(line: string): HeaderMatch | null {
  const trimmed = line.trim();
  const m = HEADER_RE.exec(trimmed);
  if (!m) return null;
  const speaker = m[1].trim();
  if (speaker === '' || SENTENCE_END_RE.test(speaker)) return null;
  const startSec = parseHms(m[2]);
  if (startSec === null) return null;
  const usesSlash = /\/\s*\d{1,3}:\d{2}(?::\d{2})?$/.test(trimmed);
  // Plain-space separator is ambiguous with prose ending in a time: keep the speaker short.
  if (!usesSlash && speaker.length > 20) return null;
  return { speaker, startSec, usesSlash };
}

/** `[hh:mm:ss] name: text` */
function matchBracket(line: string): { speaker: string; startSec: number; text: string } | null {
  const m = BRACKET_RE.exec(line.trim());
  if (!m) return null;
  const startSec = parseHms(m[1]);
  const speaker = m[2].trim();
  if (startSec === null || speaker === '' || SENTENCE_END_RE.test(speaker)) return null;
  return { speaker, startSec, text: m[3].trim() };
}

/** `name: text` (no time). Only a candidate; the caller requires corroboration. */
function matchColon(line: string): { speaker: string; text: string } | null {
  const m = COLON_RE.exec(line.trim());
  if (!m) return null;
  const speaker = m[1].trim();
  if (speaker === '' || SENTENCE_END_RE.test(speaker) || speaker.split(/\s+/).length > 2) return null;
  return { speaker, text: m[2].trim() };
}

function parseTurns(lines: string[]): { turns: Turn[]; preamble: string[] } {
  const isBlank = (i: number): boolean => lines[i].trim() === '';
  const plainCount = new Map<string, number>();
  for (let i = 0; i < lines.length; i += 1) {
    if (isBlank(i)) continue;
    const h = matchHeader(lines[i]);
    if (h && !h.usesSlash) plainCount.set(h.speaker, (plainCount.get(h.speaker) ?? 0) + 1);
  }

  const turns: Turn[] = [];
  const preamble: string[] = [];
  const known = new Set<string>();
  let current: Turn | null = null;
  const open = (speaker: string, startSec: number, texts: string[]): void => {
    current = { speaker, startSec, texts };
    turns.push(current);
    known.add(speaker);
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (isBlank(i)) continue;
    const atTurnStart = i === 0 || isBlank(i - 1);
    const hasNext = i + 1 < lines.length && !isBlank(i + 1);
    const br = matchBracket(lines[i]);
    if (br) {
      open(br.speaker, br.startSec, br.text === '' ? [] : [br.text]);
      continue;
    }
    const h = matchHeader(lines[i]);
    if (h) {
      let ok: boolean;
      if (h.usesSlash) ok = true;
      else if (atTurnStart) ok = hasNext;
      else {
        const single = !/\s/.test(h.speaker) && h.speaker.length <= 10 && !PARTICLE_END_RE.test(h.speaker);
        ok =
          hasNext &&
          h.speaker.length <= 12 &&
          (LABEL_RE.test(h.speaker) || known.has(h.speaker) || (plainCount.get(h.speaker) ?? 0) >= 2 || single);
      }
      if (ok) {
        open(h.speaker, h.startSec, []);
        continue;
      }
    }
    const content = lines[i].trim();
    if (current) (current as Turn).texts.push(content);
    else preamble.push(content);
  }
  return { turns, preamble };
}

/** Fallback for time-less `name: text` chats: a name must repeat (or look like a generic label) to count as a speaker. */
function parseColonTurns(lines: string[]): { turns: Turn[]; preamble: string[] } {
  const counts = new Map<string, number>();
  for (const l of lines) {
    const c = matchColon(l);
    if (c) counts.set(c.speaker, (counts.get(c.speaker) ?? 0) + 1);
  }
  // A conversation (two or more names that each repeat) also admits one-off names; otherwise only repeats count.
  const conversation = [...counts.values()].filter((n) => n >= 2).length >= 2;
  const turns: Turn[] = [];
  const preamble: string[] = [];
  let current: Turn | null = null;
  for (const l of lines) {
    if (l.trim() === '') continue;
    const c = matchColon(l);
    if (c && (conversation || (counts.get(c.speaker) ?? 0) >= 2 || LABEL_RE.test(c.speaker))) {
      current = { speaker: c.speaker, startSec: 0, texts: [c.text] };
      turns.push(current);
      continue;
    }
    if (current) (current as Turn).texts.push(l.trim());
    else preamble.push(l.trim());
  }
  return { turns, preamble };
}

export function parseClovaTranscriptDetailed(text: string): ClovaParseResult {
  const warnings: string[] = [];
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let { turns, preamble } = parseTurns(lines);
  if (turns.length === 0) ({ turns, preamble } = parseColonTurns(lines));

  if (turns.length === 0) {
    const whole = normalized.trim();
    const utterances: Utterance[] = whole === '' ? [] : [{ startSec: 0, speaker: null, text: whole }];
    if (whole !== '') warnings.push('화자/시간 헤더를 찾지 못해 전체를 하나의 발화로 처리했습니다.');
    return {
      transcript: { utterances, durationSec: 0, model: 'clova', source: 'import', gaps: [] },
      preamble: [],
      warnings,
    };
  }

  if (preamble.length > 0) warnings.push(`첫 발화 앞의 ${preamble.length}줄을 머리말로 분리했습니다.`);

  const utterances: Utterance[] = [];
  let previousStart = -1;
  for (const turn of turns) {
    const body = turn.texts.join(' ').trim();
    if (body === '') {
      warnings.push(`내용이 없는 발화를 건너뜀: ${turn.speaker} / ${turn.startSec}초`);
      continue;
    }
    if (turn.startSec < previousStart) {
      warnings.push(`시간이 되돌아감: ${turn.speaker} / ${turn.startSec}초 (파일 순서 유지)`);
    }
    previousStart = turn.startSec;
    utterances.push({ startSec: turn.startSec, speaker: turn.speaker, text: body });
  }

  // A text export has no audio length: the last utterance's start is only a lower bound. Add an allowance
  // for how long that utterance takes to say (~4 chars/s, 5..300 s) so citations at or just after its start
  // are never rejected by the summary's timestamp check (which also has its own slack).
  let durationSec = 0;
  if (utterances.length > 0) {
    const last = utterances[utterances.length - 1];
    const spoken = Math.min(300, Math.max(5, Math.ceil(Array.from(last.text).length / 4)));
    durationSec = last.startSec + spoken;
  }
  return {
    transcript: { utterances, durationSec, model: 'clova', source: 'import', gaps: [] },
    preamble,
    warnings,
  };
}

export function parseClovaTranscript(text: string): Transcript {
  return parseClovaTranscriptDetailed(text).transcript;
}
