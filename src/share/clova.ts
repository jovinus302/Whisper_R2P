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
const SENTENCE_END_RE = /[.?!,]$/;

interface HeaderMatch {
  speaker: string;
  startSec: number;
}

/** Returns the header parts if `line` looks like `<speaker> / <time>` (context rules are checked by the caller). */
function matchHeader(line: string, hasNextTextLine: boolean): HeaderMatch | null {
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
  // A header with nothing under it is only trusted when the slash makes the intent explicit.
  if (!hasNextTextLine && !usesSlash) return null;
  return { speaker, startSec };
}

export function parseClovaTranscriptDetailed(text: string): ClovaParseResult {
  const warnings: string[] = [];
  const normalized = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const isBlank = (i: number): boolean => lines[i].trim() === '';

  const turns: { speaker: string; startSec: number; texts: string[] }[] = [];
  const preamble: string[] = [];
  let current: { speaker: string; startSec: number; texts: string[] } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    if (isBlank(i)) continue;
    const atTurnStart = i === 0 || isBlank(i - 1);
    if (atTurnStart) {
      const hasNext = i + 1 < lines.length && !isBlank(i + 1);
      const h = matchHeader(lines[i], hasNext);
      if (h) {
        current = { speaker: h.speaker, startSec: h.startSec, texts: [] };
        turns.push(current);
        continue;
      }
    }
    const content = lines[i].trim();
    if (current) current.texts.push(content);
    else preamble.push(content);
  }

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
