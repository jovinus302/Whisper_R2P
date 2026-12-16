import { describe, expect, it } from 'vitest';
import type { MeetingMeta, Transcript } from '../../src/types';
import {
  MINUTES_MODEL,
  isMinutesTranscript,
  minutesText,
  minutesTranscript,
  normalizeMinutesText,
  parseMeetingNote,
  parseTranscriptNote,
  renderNewMeetingNote,
  renderTranscriptLines,
  renderTranscriptNote,
} from '../../src/vault';
import type { CanonicalRecord } from '../../src/vault';
import { MINUTES_FIXTURE } from '../llm/fixtures';

const tinput = (t: Transcript) => ({
  name: '2026-03-05 도서관 (transcript)',
  meetingName: '2026-03-05 도서관',
  title: '도서관 과제 리뷰',
  date: '2026-03-05',
  transcript: t,
  fingerprint: 'minutes-0001',
});

describe('minutes transcript note', () => {
  it('round-trips the fixture byte for byte (blank lines, headings, circled numbers, greeting)', () => {
    const t = minutesTranscript(MINUTES_FIXTURE);
    expect(t.model).toBe(MINUTES_MODEL);
    expect(t.source).toBe('import');
    expect(t.utterances).toHaveLength(1);
    expect(t.utterances[0].speaker).toBeNull();
    const note = renderTranscriptNote(tinput(t));
    expect(note).toContain('# 도서관 과제 리뷰 (회의록 원문)');
    const back = parseTranscriptNote(note);
    expect(isMinutesTranscript(back)).toBe(true);
    expect(minutesText(back)).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    expect(minutesText(back)).toContain('### ① 일정의 현실성');
    expect(minutesText(back).startsWith('오늘 리뷰 내용 정리해서 공유드려요.\n\n# ')).toBe(true);
  });

  it('keeps structural-looking lines and leading spaces of the original', () => {
    const src = '첫 줄\n\n  들여쓴 줄\n**[00:01:10] 가나다**\n> [!warning] 00:00:00–00:00:10 전사 실패\n끝';
    const back = parseTranscriptNote(renderTranscriptNote(tinput(minutesTranscript(src))));
    expect(minutesText(back)).toBe(src);
  });

  it('normalizes CRLF, BOM and trailing blanks', () => {
    expect(normalizeMinutesText('﻿\r\n가나다  \r\n\r\n라마바\t\r\n\r\n')).toBe('가나다\n\n라마바');
  });

  it('ordinary transcript notes are unaffected (blank lines inside a block are still dropped)', () => {
    const t: Transcript = { utterances: [{ startSec: 5, speaker: '화자1', text: '가\n나' }], durationSec: 10, model: 'm', source: 'gateway', gaps: [] };
    const back = parseTranscriptNote(renderTranscriptNote(tinput(t)));
    expect(back.utterances[0].text).toBe('가 나');
    expect(renderTranscriptNote(tinput(t))).toContain('(전사)');
  });

  it('renderTranscriptLines gives the raw text for minutes, the old format otherwise', () => {
    expect(renderTranscriptLines(minutesTranscript(MINUTES_FIXTURE))).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    const t: Transcript = { utterances: [{ startSec: 5, speaker: '화자1', text: '가' }], durationSec: 10, model: 'm', source: 'gateway', gaps: [] };
    expect(renderTranscriptLines(t)).toBe('[00:00:05] 화자1: 가');
  });
});

describe('meeting note markers', () => {
  const meta: MeetingMeta = { title: '도서관 과제 리뷰', date: '2026-03-05', attendees: [], sourceKind: 'minutes' };
  const canon = (origin: CanonicalRecord['origin']): CanonicalRecord => ({ origin, format: 'markdown', markdown: '본문', summary: null });
  const render = (m: MeetingMeta, origin: CanonicalRecord['origin']): string =>
    renderNewMeetingNote({
      name: '2026-03-05 도서관 과제 리뷰',
      meta: m,
      project: '알파',
      attendees: [],
      attendeesInferred: false,
      transcriptName: '2026-03-05 도서관 과제 리뷰 (transcript)',
      transcription: 'import:minutes',
      summaryModel: 'm',
      canonical: canon(origin),
    });
  const P = 'R2P/Meetings/2026/03/2026-03-05 도서관 과제 리뷰.md';

  it('writes source_kind only when set and parses it back', () => {
    const text = render(meta, { kind: 'pipeline', model: 'm1', at: '2026-03-05T10:00:00', source: 'minutes' });
    expect(text).toContain('source_kind: minutes');
    expect(parseMeetingNote(P, text).frontmatter.sourceKind).toBe('minutes');
    const plain = render({ ...meta, sourceKind: undefined }, { kind: 'pipeline', model: 'm1', at: '2026-03-05T10:00:00' });
    expect(plain).not.toContain('source_kind');
    expect(parseMeetingNote(P, plain).frontmatter.sourceKind).toBeUndefined();
  });

  it('headers and origin extras for restructured and verbatim minutes; old origins unchanged', () => {
    const a = render(meta, { kind: 'pipeline', model: 'm1', at: '2026-03-05T10:00:00', source: 'minutes' });
    expect(a).toContain('> [!abstract] 기준 정리본 · 가져온 회의록 정리 · m1 · 2026-03-05 10:00');
    const b = render(meta, { kind: 'pipeline', model: 'verbatim', at: '2026-03-05T10:00:00', source: 'minutes', mode: 'verbatim' });
    expect(b).toContain('> [!abstract] 기준 정리본 · 가져온 회의록 (원문 그대로) · 2026-03-05 10:00');
    const origin = parseMeetingNote(P, b).canonical?.origin;
    expect(origin).toMatchObject({ kind: 'pipeline', source: 'minutes', mode: 'verbatim' });
    const c = render({ ...meta, sourceKind: undefined }, { kind: 'pipeline', model: 'm1', at: '2026-03-05T10:00:00' });
    expect(c).toContain('> [!abstract] 기준 정리본 · m1 · 2026-03-05 10:00');
    // re-rendering the parsed origin keeps the extras
    const again = render(meta, origin as CanonicalRecord['origin']);
    expect(again).toBe(b);
  });
});
