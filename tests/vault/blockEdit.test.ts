import { describe, expect, it } from 'vitest';
import { mergeTranscriptBlocks, parseTranscriptNote, revertBlockEdit, rewriteTranscriptSpeakers, splitTranscriptBlock } from '../../src/vault';

const PRE = [
  '---',
  'type: transcript',
  'meeting: "[[샘플 회의]]"',
  'date: 2026-11-30',
  'tags: [회의]',
  'duration_sec: 400',
  '---',
  '손으로 쓴 문단입니다.',
  '',
  '# 샘플 회의 (전사)',
  '',
].join('\n');

const BLOCKS = [
  '**[00:00:05] 화자 1**\n안녕하세요 오늘 회의 시작합니다.\n네 알겠습니다.',
  '> [!warning] 00:01:00–00:01:30 전사 실패 (업로드 실패)',
  '**[00:01:40] 화자 2**\n둘째 발언입니다.',
  '**[00:02:00] 화자 2**\n같은 화자의 이어지는 발언입니다.',
  '**[00:03:00] 화자 1**\n마지막 발언입니다. 끝났습니다.',
];
const NOTE = PRE + BLOCKS.join('\n\n') + '\n';
const FROM = ['화자 1', '화자 2', '화자 2', '화자 1'];
const spk = (t: string) => parseTranscriptNote(t).utterances.map((u) => u.speaker);

describe('splitTranscriptBlock', () => {
  const parts = [
    { speaker: '화자 1', startSec: null, lines: ['안녕하세요 오늘 회의 시작합니다.'] },
    { speaker: '김하늘', startSec: 12, lines: ['네 알겠습니다.'] },
  ];

  it('replaces only that block; everything else is byte-identical', () => {
    const e = splitTranscriptBlock(NOTE, FROM, 0, parts)!;
    const expected = PRE + ['**[00:00:05] 화자 1**\n안녕하세요 오늘 회의 시작합니다.\n\n**[00:00:12] 김하늘**\n네 알겠습니다.', ...BLOCKS.slice(1)].join('\n\n') + '\n';
    expect(e.text).toBe(expected);
    expect(e.text.startsWith(PRE)).toBe(true);
    expect(e.text.endsWith(BLOCKS.slice(1).join('\n\n') + '\n')).toBe(true);
  });

  it('round-trips through the parser and rewriteTranscriptSpeakers', () => {
    const e = splitTranscriptBlock(NOTE, FROM, 0, parts)!;
    const t = parseTranscriptNote(e.text);
    expect(t.utterances.map((u) => [u.startSec, u.speaker, u.text])).toEqual([
      [5, '화자 1', '안녕하세요 오늘 회의 시작합니다.'],
      [12, '김하늘', '네 알겠습니다.'],
      [100, '화자 2', '둘째 발언입니다.'],
      [120, '화자 2', '같은 화자의 이어지는 발언입니다.'],
      [180, '화자 1', '마지막 발언입니다. 끝났습니다.'],
    ]);
    expect(t.gaps).toHaveLength(1);
    const renamed = rewriteTranscriptSpeakers(e.text, spk(e.text), ['화자 1', '김하늘', '이준', '화자 2', '화자 1'])!;
    expect(spk(renamed)).toEqual(['화자 1', '김하늘', '이준', '화자 2', '화자 1']);
  });

  it('two cuts make three blocks; the last block can be split too', () => {
    const e = splitTranscriptBlock(NOTE, FROM, 3, [
      { speaker: '화자 1', startSec: null, lines: ['마지막 발언입니다.'] },
      { speaker: '화자 2', startSec: 190, lines: ['끝났습니다.'] },
      { speaker: '화자 1', startSec: 195, lines: ['정말요.'] },
    ])!;
    expect(parseTranscriptNote(e.text).utterances.map((u) => [u.startSec, u.speaker])).toEqual([[5, '화자 1'], [100, '화자 2'], [120, '화자 2'], [180, '화자 1'], [190, '화자 2'], [195, '화자 1']]);
    expect(e.text.startsWith(NOTE.slice(0, NOTE.indexOf('**[00:03:00]')))).toBe(true);
  });

  it('splits the first block of a note and a block followed by a gap line', () => {
    const e = splitTranscriptBlock(NOTE, FROM, 0, parts)!;
    expect(e.text.indexOf('> [!warning]')).toBeGreaterThan(e.text.indexOf('**[00:00:12] 김하늘**'));
  });

  it('keeps CRLF notes consistent and the header time as written', () => {
    const crlf = NOTE.replace(/\n/g, '\r\n');
    const e = splitTranscriptBlock(crlf, FROM, 0, parts)!;
    expect(e.text.includes('\n') && !/[^\r]\n/.test(e.text)).toBe(true);
    expect(spk(e.text)).toEqual(['화자 1', '김하늘', '화자 2', '화자 2', '화자 1']);
  });

  it('escapes a line that looks like a header', () => {
    const e = splitTranscriptBlock(NOTE, FROM, 2, [
      { speaker: '화자 2', startSec: null, lines: ['둘째'] },
      { speaker: '화자 1', startSec: 110, lines: ['**[00:00:09] 가짜**'] },
    ])!;
    expect(spk(e.text)).toEqual(['화자 1', '화자 2', '화자 2', '화자 1', '화자 1']);
    expect(parseTranscriptNote(e.text).utterances[3].text).toBe('**[00:00:09] 가짜**');
  });

  it('returns null on a mismatch, a one-part split, or an empty block', () => {
    expect(splitTranscriptBlock(NOTE, ['화자 1', '화자 2', '화자 1', '화자 1'], 0, parts)).toBeNull();
    expect(splitTranscriptBlock(NOTE, FROM.slice(0, 3), 0, parts)).toBeNull();
    expect(splitTranscriptBlock(NOTE, FROM, 0, parts.slice(0, 1))).toBeNull();
    const empty = PRE + '**[00:00:05] 화자 1**\n\n**[00:00:20] 화자 2**\n말\n';
    expect(splitTranscriptBlock(empty, ['화자 1', '화자 2'], 0, parts)).toBeNull();
  });

  it('is undone byte for byte', () => {
    const e = splitTranscriptBlock(NOTE, FROM, 0, parts)!;
    expect(revertBlockEdit(e.text, e)).toBe(NOTE);
    expect(revertBlockEdit(e.text.replace('네 알겠습니다.', '다르게 고쳤습니다.'), e)).toBeNull();
  });
});

describe('mergeTranscriptBlocks', () => {
  it('joins block k to the one above (same speaker) and undoes byte for byte', () => {
    const e = mergeTranscriptBlocks(NOTE, FROM, 2)!;
    expect(e.text).toBe(PRE + [BLOCKS[0], BLOCKS[1], '**[00:01:40] 화자 2**\n둘째 발언입니다.\n같은 화자의 이어지는 발언입니다.', BLOCKS[4]].join('\n\n') + '\n');
    expect(parseTranscriptNote(e.text).utterances).toHaveLength(3);
    expect(revertBlockEdit(e.text, e)).toBe(NOTE);
  });

  it('refuses different speakers, the first block and a gap line between', () => {
    expect(mergeTranscriptBlocks(NOTE, FROM, 1)).toBeNull();
    expect(mergeTranscriptBlocks(NOTE, FROM, 0)).toBeNull();
    const withGap = PRE + '**[00:00:05] 화자 1**\n가\n\n> [!warning] 00:01:00–00:01:30 전사 실패\n\n**[00:01:40] 화자 1**\n나\n';
    expect(mergeTranscriptBlocks(withGap, ['화자 1', '화자 1'], 1)).toBeNull();
  });

  it('split then merge gives the original text back', () => {
    const s = splitTranscriptBlock(NOTE, FROM, 0, [
      { speaker: '화자 1', startSec: null, lines: ['안녕하세요 오늘 회의 시작합니다.'] },
      { speaker: '화자 1', startSec: 12, lines: ['네 알겠습니다.'] },
    ])!;
    const m = mergeTranscriptBlocks(s.text, spk(s.text), 1)!;
    expect(m.text).toBe(NOTE);
  });
});
