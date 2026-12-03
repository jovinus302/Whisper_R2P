import { describe, expect, it } from 'vitest';
import { parseTranscriptNote, rewriteTranscriptSpeakers } from '../../src/vault';

const NOTE = [
  '---',
  'type: transcript',
  'meeting: "[[샘플 회의]]"',
  'date: 2026-11-30',
  'tags: [회의]',
  'aliases:',
  '  - 샘플',
  'duration_sec: 300',
  '---',
  '손으로 쓴 문단입니다.',
  '![[첨부 이미지.png]]',
  '',
  '# 샘플 회의 (전사)',
  '',
  '**[00:00:05] 화자 1**',
  '첫 번째 발언입니다.',
  '',
  '> [!warning] 00:01:00–00:01:30 전사 실패 (업로드 실패)',
  '',
  '**[00:01:40] 화자 2**',
  '\\**[00:00:09] 가짜**',
  '두 번째 발언입니다.',
  '',
  '**[00:02:00]**',
  '화자가 없는 발언입니다.',
  '',
  '**[100:00:01] 화자 1**',
  '시간 표기가 긴 발언입니다.',
  '',
].join('\n');

const FROM = ['화자 1', '화자 2', null, '화자 1'];

describe('rewriteTranscriptSpeakers', () => {
  it('changes only the replaced header lines', () => {
    const to = ['김하늘', '화자 2', '이준', '화자 1'];
    const out = rewriteTranscriptSpeakers(NOTE, FROM, to)!;
    expect(out).not.toBeNull();
    const a = NOTE.split('\n');
    const b = out.split('\n');
    expect(b).toHaveLength(a.length);
    const diff = a.map((l, i) => (l === b[i] ? null : [l, b[i]])).filter((x) => x !== null);
    expect(diff).toEqual([
      ['**[00:00:05] 화자 1**', '**[00:00:05] 김하늘**'],
      ['**[00:02:00]**', '**[00:02:00] 이준**'],
    ]);
    const t = parseTranscriptNote(out);
    expect(t.utterances.map((u) => u.speaker)).toEqual(to);
    expect(t.utterances.map((u) => u.text)).toEqual(parseTranscriptNote(NOTE).utterances.map((u) => u.text));
    expect(out).toContain('tags: [회의]');
    expect(out).toContain('손으로 쓴 문단입니다.');
  });

  it('keeps CRLF on every line, including changed headers', () => {
    const crlf = NOTE.replace(/\n/g, '\r\n');
    const out = rewriteTranscriptSpeakers(crlf, FROM, ['김하늘', '이준', '화자 2', '화자 1'])!;
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    expect(out.split('\r\n')).toHaveLength(crlf.split('\r\n').length);
    expect(out).toContain('**[00:00:05] 김하늘**\r\n');
    expect(out).toContain('**[00:02:00] 화자 2**\r\n');
    expect(parseTranscriptNote(out).utterances.map((u) => u.speaker)).toEqual(['김하늘', '이준', '화자 2', '화자 1']);
  });

  it('clears a speaker with null or empty and keeps a long time text as written', () => {
    const out = rewriteTranscriptSpeakers(NOTE, FROM, [null, '', '화자 1', '박서연'])!;
    const lines = out.split('\n');
    expect(lines).toContain('**[00:00:05]**');
    expect(lines).toContain('**[00:01:40]**');
    expect(lines).toContain('**[00:02:00] 화자 1**');
    expect(lines).toContain('**[100:00:01] 박서연**');
  });

  it('returns null when the note does not match', () => {
    expect(rewriteTranscriptSpeakers(NOTE, FROM.slice(0, 3), ['a', 'b', 'c'])).toBeNull(); // fewer headers expected
    expect(rewriteTranscriptSpeakers(NOTE, [...FROM, '화자 3'], [...FROM, 'x'])).toBeNull(); // more headers expected
    expect(rewriteTranscriptSpeakers(NOTE, ['화자 2', '화자 2', null, '화자 1'], FROM)).toBeNull(); // speaker differs
    expect(rewriteTranscriptSpeakers(NOTE, FROM, ['a'])).toBeNull(); // lengths differ
  });

  it('returns the input when nothing changes', () => {
    expect(rewriteTranscriptSpeakers(NOTE, FROM, FROM)).toBe(NOTE);
  });
});
