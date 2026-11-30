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

describe('parseClovaTranscript without blank lines', () => {
  it('splits "이름 mm:ss" turns pasted without blank lines', () => {
    const t = parseClovaTranscript('박구름 00:01\n안녕하세요\n시작합니다\n김하늘 00:10\n네 좋습니다\n박구름 01:02:03\n마무리합니다\n');
    expect(t.utterances).toEqual([
      { startSec: 1, speaker: '박구름', text: '안녕하세요 시작합니다' },
      { startSec: 10, speaker: '김하늘', text: '네 좋습니다' },
      { startSec: 3723, speaker: '박구름', text: '마무리합니다' },
    ]);
  });

  it('splits "화자N mm:ss" headers', () => {
    const t = parseClovaTranscript('화자1 00:01\n하나\n화자2 00:05\n둘\n');
    expect(t.utterances.map((u) => [u.speaker, u.startSec, u.text])).toEqual([
      ['화자1', 1, '하나'],
      ['화자2', 5, '둘'],
    ]);
  });

  it('parses "[hh:mm:ss] 이름: text"', () => {
    const t = parseClovaTranscript('[00:00:05] 박구름: 안녕하세요\n[00:00:12] 김하늘: 네\n이어서 말합니다\n');
    expect(t.utterances).toEqual([
      { startSec: 5, speaker: '박구름', text: '안녕하세요' },
      { startSec: 12, speaker: '김하늘', text: '네 이어서 말합니다' },
    ]);
  });

  it('parses "이름: text" chats when names repeat', () => {
    const t = parseClovaTranscript('박구름: 안녕하세요\n김하늘: 네\n박구름: 시작할게요\n계속합니다\n김하늘: 알겠습니다\n이봉우: 저도요\n');
    expect(t.utterances.map((u) => [u.speaker, u.text])).toEqual([
      ['박구름', '안녕하세요'],
      ['김하늘', '네'],
      ['박구름', '시작할게요 계속합니다'],
      ['김하늘', '알겠습니다'],
      ['이봉우', '저도요'],
    ]);
  });

  it('does not mistake ordinary colon/time sentences for headers', () => {
    const t = parseClovaTranscript('이것은 그냥 문장입니다. 비고: 내일 오전 회의는 내일 14:00\n두 번째 줄입니다\n회의는 내일 14:00\n끝');
    expect(t.utterances).toHaveLength(1);
    expect(t.utterances[0].speaker).toBeNull();
  });

  it('keeps a single "이름: 내용" line as plain text', () => {
    const t = parseClovaTranscript('참고: 이 문서는 예시입니다');
    expect(t.utterances[0].speaker).toBeNull();
  });
});

describe('speaker order', () => {
  it('lists speakers by first appearance, not by generic label', async () => {
    const { listSpeakers } = await import('../../src/app');
    const mk = (speaker: string, startSec: number) => ({ startSec, speaker, text: '충분히 긴 발화 내용입니다' });
    const r = listSpeakers({
      utterances: [mk('박구름', 0), mk('화자 2', 5), mk('김하늘', 9), mk('화자 1', 12), mk('박구름', 20)],
      durationSec: 30,
      model: '',
      source: 'import',
      gaps: [],
    });
    expect(r.map((x) => x.label)).toEqual(['박구름', '화자 2', '김하늘', '화자 1']);
  });
});
