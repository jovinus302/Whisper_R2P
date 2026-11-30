import { describe, expect, it } from 'vitest';
import { parseClovaTranscript, parseClovaTranscriptDetailed } from '../../src/share/clova';

describe('parseClovaTranscript', () => {
  it('parses normal turns with mm:ss headers', () => {
    const text = '화자 1 / 01:05\n안녕하세요 회의 시작합니다.\n\n화자 2 / 01:30\n네 알겠습니다.\n';
    const t = parseClovaTranscript(text);
    expect(t.utterances).toEqual([
      { startSec: 65, speaker: '화자 1', text: '안녕하세요 회의 시작합니다.' },
      { startSec: 90, speaker: '화자 2', text: '네 알겠습니다.' },
    ]);
    expect(t.source).toBe('import');
    expect(t.model).toBe('clova');
    // last start (90) + spoken allowance for '네 알겠습니다.' (minimum 5 s)
    expect(t.durationSec).toBe(95);
    expect(t.gaps).toEqual([]);
  });

  it('parses h:mm:ss headers and space separators', () => {
    const t = parseClovaTranscript('참석자 1 00:00\n시작\n\n참석자 2 1:02:03\n한 시간 뒤\n');
    expect(t.utterances.map((u) => [u.speaker, u.startSec])).toEqual([
      ['참석자 1', 0],
      ['참석자 2', 3723],
    ]);
    expect(t.durationSec).toBe(3728);
  });

  it('estimates the audio length as last start plus an allowance scaled to its text, capped at 300 s', () => {
    const long = parseClovaTranscript(`김하늘 / 00:10
${'가'.repeat(400)}
`);
    expect(long.durationSec).toBe(10 + 100);
    const huge = parseClovaTranscript(`김하늘 / 00:10
${'가'.repeat(5000)}
`);
    expect(huge.durationSec).toBe(10 + 300);
  });

  it('joins multi-line text with a single space', () => {
    const t = parseClovaTranscript('김하늘 / 00:10\n첫 줄\n둘째 줄\n셋째 줄\n');
    expect(t.utterances).toHaveLength(1);
    expect(t.utterances[0].text).toBe('첫 줄 둘째 줄 셋째 줄');
  });

  it('keeps names with spaces and job titles', () => {
    const t = parseClovaTranscript('김 팀장 / 12:30\n보고드립니다.\n\n이바다 대리 / 12:45\n확인했습니다.\n');
    expect(t.utterances.map((u) => u.speaker)).toEqual(['김 팀장', '이바다 대리']);
    expect(t.utterances[0].startSec).toBe(750);
  });

  it('keeps consecutive turns by the same speaker separate', () => {
    const t = parseClovaTranscript('박구름 / 00:01\n하나\n\n박구름 / 00:20\n둘\n');
    expect(t.utterances).toHaveLength(2);
    expect(t.utterances.every((u) => u.speaker === '박구름')).toBe(true);
  });

  it('captures a preamble and reports it', () => {
    const r = parseClovaTranscriptDetailed('주간 회의록\n2026.11.30 월요일\n\n화자 1 / 00:03\n시작합니다.\n');
    expect(r.preamble).toEqual(['주간 회의록', '2026.11.30 월요일']);
    expect(r.transcript.utterances).toHaveLength(1);
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('does not treat a text line ending in a time as a header', () => {
    const t = parseClovaTranscript('화자 1 / 00:05\n회의는 내일 14:00\n계속 이어집니다.\n');
    expect(t.utterances).toHaveLength(1);
    expect(t.utterances[0].text).toBe('회의는 내일 14:00 계속 이어집니다.');
  });

  it('tolerates stray blank lines between turns and inside a turn', () => {
    const t = parseClovaTranscript('\n\n화자 1 / 00:05\n하나\n\n\n\n화자 2 / 00:09\n둘\n\n이어서 말합니다\n\n\n');
    expect(t.utterances).toHaveLength(2);
    expect(t.utterances[1].text).toBe('둘 이어서 말합니다');
  });

  it('handles CRLF and a BOM', () => {
    const t = parseClovaTranscript('﻿화자 1 / 00:05\r\n안녕\r\n\r\n화자 2 / 00:07\r\n네\r\n');
    expect(t.utterances.map((u) => u.text)).toEqual(['안녕', '네']);
    expect(t.utterances[0].speaker).toBe('화자 1');
  });

  it('degrades to one null-speaker utterance when there is no header', () => {
    const t = parseClovaTranscript('헤더가 없는 그냥 텍스트\n두 번째 줄');
    expect(t.utterances).toEqual([{ startSec: 0, speaker: null, text: '헤더가 없는 그냥 텍스트\n두 번째 줄' }]);
    expect(t.durationSec).toBe(0);
  });

  it('returns no utterances for empty input', () => {
    expect(parseClovaTranscript('').utterances).toEqual([]);
    expect(parseClovaTranscript('  \n \r\n').utterances).toEqual([]);
  });

  it('skips a header with no text and warns', () => {
    const r = parseClovaTranscriptDetailed('화자 1 / 00:05\n\n화자 2 / 00:09\n내용\n');
    expect(r.transcript.utterances).toEqual([{ startSec: 9, speaker: '화자 2', text: '내용' }]);
    expect(r.warnings.some((w) => w.includes('건너뜀'))).toBe(true);
  });

  it('keeps file order and warns for non-monotonic times', () => {
    const r = parseClovaTranscriptDetailed('화자 1 / 00:50\n뒤\n\n화자 2 / 00:10\n앞\n');
    expect(r.transcript.utterances.map((u) => u.startSec)).toEqual([50, 10]);
    expect(r.warnings.some((w) => w.includes('되돌아감'))).toBe(true);
  });
});
