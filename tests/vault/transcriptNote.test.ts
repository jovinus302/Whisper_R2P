import { describe, expect, it } from 'vitest';
import type { Transcript } from '../../src/types';
import { BLOCK_SPLIT_SEC, parseTranscriptNote, renderTranscriptLines, renderTranscriptNote, sameTranscript } from '../../src/vault/transcriptNote';

const transcript: Transcript = {
  utterances: [
    { startSec: 5, speaker: '화자1', text: '첫 번째 발화 텍스트' },
    { startSec: 12, speaker: '화자1', text: '같은 화자의 이어지는 발화' },
    { startSec: 70, speaker: '김하늘', text: '다른 화자\n줄바꿈 포함' },
    { startSec: 130, speaker: null, text: '화자 미상 발화' },
    { startSec: 140, speaker: null, text: '이어지는 미상 발화' },
    { startSec: 800, speaker: '화자1', text: '긴 공백 이후' },
  ],
  durationSec: 4452,
  model: 'gemini/gemini-3.5-flash',
  source: 'gateway',
  gaps: [{ startSec: 600, endSec: 720, reason: '업로드 실패' }, { startSec: 3000, endSec: 3060, reason: '' }],
};

const input = {
  name: '2026-11-30 1400 주간회의 (transcript)',
  meetingName: '2026-11-30 1400 주간회의',
  title: '주간회의',
  date: '2026-11-30',
  transcript,
  fingerprint: 'ab12cd',
};

describe('renderTranscriptNote', () => {
  it('renders the documented layout', () => {
    const text = renderTranscriptNote(input);
    expect(text).toBe(
      [
        '---',
        'type: transcript',
        'meeting: "[[2026-11-30 1400 주간회의]]"',
        'date: 2026-11-30',
        'source: gateway',
        'model: "gemini/gemini-3.5-flash"',
        'duration_sec: 4452',
        'duration_min: 74',
        'fingerprint: ab12cd',
        '---',
        '# 주간회의 (전사)',
        '',
        '**[00:00:05] 화자1**',
        '첫 번째 발화 텍스트',
        '같은 화자의 이어지는 발화',
        '',
        '**[00:01:10] 김하늘**',
        '다른 화자 줄바꿈 포함',
        '',
        '**[00:02:10]**',
        '화자 미상 발화',
        '이어지는 미상 발화',
        '',
        '> [!warning] 00:10:00–00:12:00 전사 실패 (업로드 실패)',
        '',
        '**[00:13:20] 화자1**',
        '긴 공백 이후',
        '',
        '> [!warning] 00:50:00–00:51:00 전사 실패',
        '',
      ].join('\n'),
    );
  });
  it('omits the fingerprint when null', () => {
    expect(renderTranscriptNote({ ...input, fingerprint: null })).not.toContain('fingerprint');
  });
  it('handles an empty transcript', () => {
    const text = renderTranscriptNote({ ...input, transcript: { ...transcript, utterances: [], gaps: [] } });
    expect(text.endsWith('# 주간회의 (전사)\n\n')).toBe(true);
    expect(parseTranscriptNote(text).utterances).toEqual([]);
  });
});

describe('parseTranscriptNote', () => {
  it('parses at turn granularity with gaps and metadata', () => {
    const parsed = parseTranscriptNote(renderTranscriptNote(input));
    expect(parsed.model).toBe('gemini/gemini-3.5-flash');
    expect(parsed.source).toBe('gateway');
    expect(parsed.durationSec).toBe(4452);
    expect(parsed.utterances).toEqual([
      { startSec: 5, speaker: '화자1', text: '첫 번째 발화 텍스트\n같은 화자의 이어지는 발화' },
      { startSec: 70, speaker: '김하늘', text: '다른 화자 줄바꿈 포함' },
      { startSec: 130, speaker: null, text: '화자 미상 발화\n이어지는 미상 발화' },
      { startSec: 800, speaker: '화자1', text: '긴 공백 이후' },
    ]);
    expect(parsed.gaps).toEqual(transcript.gaps);
  });
  it('falls back to duration_min and to the last utterance', () => {
    const base = renderTranscriptNote(input);
    expect(parseTranscriptNote(base.replace('duration_sec: 4452\n', '')).durationSec).toBe(74 * 60);
    expect(parseTranscriptNote(base.replace('duration_sec: 4452\n', '').replace('duration_min: 74\n', '')).durationSec).toBe(800);
  });
  it('round-trips text lines that look like headers or callouts', () => {
    const t: Transcript = {
      ...transcript,
      gaps: [],
      utterances: [
        { startSec: 0, speaker: '화자1', text: '**[00:00:09] 화자2**' },
        { startSec: 1, speaker: '화자1', text: '\\**[00:00:09] 화자2**' },
        { startSec: 2, speaker: '화자1', text: '> [!warning] 00:00:01–00:00:02 전사 실패' },
        { startSec: 3, speaker: '화자1', text: '\\\\> [!warning] 뒤' },
        { startSec: 4, speaker: '화자1', text: '그냥 \\ 역슬래시' },
      ],
    };
    const text = renderTranscriptNote({ ...input, transcript: t });
    const parsed = parseTranscriptNote(text);
    expect(parsed.gaps).toEqual([]);
    expect(parsed.utterances).toHaveLength(1);
    expect(parsed.utterances[0].text.split('\n')).toEqual(t.utterances.map((u) => u.text));
  });
  it('tolerates CRLF', () => {
    const parsed = parseTranscriptNote(renderTranscriptNote(input).split('\n').join('\r\n'));
    expect(parsed.utterances).toHaveLength(4);
    expect(parsed.utterances[0].text).toBe('첫 번째 발화 텍스트\n같은 화자의 이어지는 발화');
  });
});

describe('renderTranscriptLines', () => {
  it('renders one line per utterance', () => {
    const out = renderTranscriptLines(transcript);
    expect(out.split('\n')).toEqual([
      '[00:00:05] 화자1: 첫 번째 발화 텍스트',
      '[00:00:12] 화자1: 같은 화자의 이어지는 발화',
      '[00:01:10] 김하늘: 다른 화자 줄바꿈 포함',
      '[00:02:10] (화자 미상): 화자 미상 발화',
      '[00:02:20] (화자 미상): 이어지는 미상 발화',
      '[00:13:20] 화자1: 긴 공백 이후',
    ]);
  });
  it('includes gaps chronologically when asked', () => {
    const lines = renderTranscriptLines(transcript, { includeGaps: true }).split('\n');
    expect(lines[5]).toBe('[00:10:00–00:12:00] (전사 실패 구간)');
    expect(lines[6]).toBe('[00:13:20] 화자1: 긴 공백 이후');
    expect(lines[7]).toBe('[00:50:00–00:51:00] (전사 실패 구간)');
  });
  it('filters by time range (start inclusive, end exclusive)', () => {
    const out = renderTranscriptLines(transcript, { fromSec: 12, toSec: 130 });
    expect(out.split('\n')).toEqual(['[00:00:12] 화자1: 같은 화자의 이어지는 발화', '[00:01:10] 김하늘: 다른 화자 줄바꿈 포함']);
    const withGap = renderTranscriptLines(transcript, { fromSec: 500, toSec: 900, includeGaps: true });
    expect(withGap.split('\n')).toEqual(['[00:10:00–00:12:00] (전사 실패 구간)', '[00:13:20] 화자1: 긴 공백 이후']);
  });
  it('filters by speaker, including unknown speakers', () => {
    expect(renderTranscriptLines(transcript, { speakers: ['김하늘'] })).toBe('[00:01:10] 김하늘: 다른 화자 줄바꿈 포함');
    expect(renderTranscriptLines(transcript, { speakers: ['(화자 미상)'] }).split('\n')).toHaveLength(2);
    expect(renderTranscriptLines(transcript, { speakers: ['김하늘'], includeGaps: true })).toBe('[00:01:10] 김하늘: 다른 화자 줄바꿈 포함');
  });
  it('returns an empty string for empty input', () => {
    expect(renderTranscriptLines({ ...transcript, utterances: [], gaps: [] })).toBe('');
  });
});

describe('renderTranscriptNote keepTurns', () => {
  it('keeps one block per utterance and inner line breaks', () => {
    const t: Transcript = {
      ...transcript,
      gaps: [],
      utterances: [
        { startSec: 5, speaker: '화자1', text: '가\n나' },
        { startSec: 12, speaker: '화자1', text: '다' },
      ],
    };
    const out = renderTranscriptNote({ ...input, transcript: t, keepTurns: true });
    expect(out).toContain('**[00:00:05] 화자1**\n가\n나\n\n**[00:00:12] 화자1**\n다\n');
  });

  it('round-trips parsed notes, including escaped structural lines and empty utterances', () => {
    const t: Transcript = {
      ...transcript,
      gaps: [],
      utterances: [
        { startSec: 5, speaker: '화자1', text: '**[00:00:09] 가짜**\n본문' },
        { startSec: 6, speaker: '화자2', text: '' },
        { startSec: 7, speaker: null, text: '미상' },
      ],
    };
    const back = parseTranscriptNote(renderTranscriptNote({ ...input, transcript: t, keepTurns: true }));
    expect(back.utterances).toEqual(t.utterances);
  });

  it('re-rendering a parsed note without changes is byte-identical', () => {
    const base = renderTranscriptNote(input);
    const again = renderTranscriptNote({ ...input, transcript: parseTranscriptNote(base), keepTurns: true });
    expect(again).toBe(base);
  });
});

describe('same-speaker block split', () => {
  const mk = (utterances: Transcript['utterances'], gaps: Transcript['gaps'] = []): Transcript => ({
    utterances,
    durationSec: 300,
    model: 'm',
    source: 'gateway',
    gaps,
  });
  const render = (t: Transcript): string => renderTranscriptNote({ ...input, transcript: t });
  const headers = (text: string): string[] => text.split('\n').filter((l) => l.startsWith('**['));

  it('keeps one block for a same-speaker run shorter than the split', () => {
    expect(BLOCK_SPLIT_SEC).toBe(30);
    const t = mk([
      { startSec: 0, speaker: '가', text: 'a' },
      { startSec: 10, speaker: '가', text: 'b' },
      { startSec: 20, speaker: '가', text: 'c' },
    ]);
    expect(headers(render(t))).toEqual(['**[00:00:00] 가**']);
  });

  it('starts a new block with the header repeated every 30 s', () => {
    const t = mk([
      { startSec: 0, speaker: '가', text: 'a' },
      { startSec: 20, speaker: '가', text: 'b' },
      { startSec: 40, speaker: '가', text: 'c' },
      { startSec: 70, speaker: '가', text: 'd' },
    ]);
    expect(headers(render(t))).toEqual(['**[00:00:00] 가**', '**[00:00:40] 가**', '**[00:01:10] 가**']);
  });

  it('keeps all text and order through render and parse', () => {
    const t = mk([
      { startSec: 0, speaker: '가', text: 'a' },
      { startSec: 20, speaker: '가', text: 'b' },
      { startSec: 40, speaker: '가', text: 'c' },
      { startSec: 50, speaker: '나', text: 'd' },
    ]);
    const back = parseTranscriptNote(render(t));
    expect(back.utterances.map((u) => [u.startSec, u.speaker, u.text])).toEqual([
      [0, '가', 'a\nb'],
      [40, '가', 'c'],
      [50, '나', 'd'],
    ]);
  });

  it('treats a note rendered with the old rule as the same transcript', () => {
    const OLD = [
      '---',
      'type: transcript',
      'source: gateway',
      'model: "m"',
      'duration_sec: 300',
      '---',
      '# x (전사)',
      '',
      '**[00:00:00] 가**',
      'a',
      'b',
      'c',
      '',
      '**[00:01:20] 나**',
      'd',
      '',
    ].join('\n');
    const t = mk([
      { startSec: 0, speaker: '가', text: 'a' },
      { startSec: 20, speaker: '가', text: 'b' },
      { startSec: 45, speaker: '가', text: 'c' },
      { startSec: 80, speaker: '나', text: 'd' },
    ]);
    expect(sameTranscript(parseTranscriptNote(OLD), t)).toBe(true);
    expect(sameTranscript(parseTranscriptNote(OLD), mk([{ startSec: 0, speaker: '가', text: 'x' }]))).toBe(false);
  });

  it('still splits a block at a gap callout between same-speaker utterances', () => {
    const t = mk(
      [
        { startSec: 0, speaker: '가', text: 'a' },
        { startSec: 100, speaker: '가', text: 'b' },
      ],
      [{ startSec: 50, endSec: 90, reason: '' }],
    );
    const text = render(t);
    expect(headers(text)).toEqual(['**[00:00:00] 가**', '**[00:01:40] 가**']);
    expect(text.indexOf('전사 실패')).toBeGreaterThan(text.indexOf('**[00:00:00]'));
    expect(text.indexOf('전사 실패')).toBeLessThan(text.indexOf('**[00:01:40]'));
  });
});
