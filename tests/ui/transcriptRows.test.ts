import { describe, expect, it } from 'vitest';
import {
  SELECTION_HEADING,
  buildTranscriptItems,
  formatClock,
  highlightRanges,
  initialOf,
  nearestItemIndex,
  searchItems,
  selectionForGpt,
  selectionText,
  speakerColorMap,
} from '../../src/ui/logic/transcriptRows';
import type { Transcript } from '../../src/types';
import { parseMeetingNote, writeMeetingNotes } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeInput } from '../vault/fixtures';

const T: Transcript = {
  utterances: [
    { startSec: 5, speaker: '화자 1', text: '알파 출시 일정부터 이야기해 볼까요.' },
    { startSec: 40, speaker: '김하늘', text: '1월 둘째 주가 가능합니다.' },
    { startSec: 90, speaker: null, text: '견적서는 제가 보내겠습니다.' },
    { startSec: 130, speaker: '화자 1', text: '알파 일정표도 갱신해 주세요.' },
  ],
  durationSec: 200,
  model: 'm',
  source: 'import',
  gaps: [{ startSec: 60, endSec: 80, reason: 'x' }],
};

describe('formatClock', () => {
  it('formats m:ss and h:mm:ss', () => {
    expect([0, 59, 60, 3599, 3600, 3729].map(formatClock)).toEqual(['0:00', '0:59', '1:00', '59:59', '1:00:00', '1:02:09']);
    expect(formatClock(-3)).toBe('0:00');
  });
});

describe('initialOf / colours', () => {
  it('uses the number of an unnamed label, the first character of a name, ? for none', () => {
    expect(initialOf('화자 2')).toBe('2');
    expect(initialOf('Speaker3')).toBe('3');
    expect(initialOf('김하늘')).toBe('김');
    expect(initialOf(null)).toBe('?');
  });

  it('assigns colours by first appearance and wraps after 8', () => {
    const m = speakerColorMap(T);
    expect([...m.entries()]).toEqual([['화자 1', 0], ['김하늘', 1], ['(화자 미상)', 2]]);
    const many: Transcript = { ...T, utterances: Array.from({ length: 10 }, (_, i) => ({ startSec: i, speaker: `P${i}`, text: 'x' })), gaps: [] };
    expect(speakerColorMap(many).get('P9')).toBe(1);
  });
});

describe('buildTranscriptItems', () => {
  it('merges gaps by time and fills end times', () => {
    const items = buildTranscriptItems(T);
    expect(items.map((i) => i.kind)).toEqual(['utt', 'utt', 'gap', 'utt', 'utt']);
    const gap = items[2];
    expect(gap).toMatchObject({ kind: 'gap', label: '전사 실패 구간 1:00–1:20' });
    const first = items[0];
    if (first.kind === 'utt') expect(first.row).toMatchObject({ index: 0, endSec: 40, timeLabel: '0:05', colorIndex: 0, initial: '1', speakerKey: '화자 1' });
    const last = items[4];
    if (last.kind === 'utt') expect(last.row.endSec).toBe(200);
  });

  it('null speaker becomes the unknown key', () => {
    const it = buildTranscriptItems(T)[3];
    if (it.kind === 'utt') expect(it.row).toMatchObject({ speaker: null, speakerKey: '(화자 미상)', initial: '?' });
  });
});

describe('search', () => {
  const items = buildTranscriptItems(T);
  it('ANDs tokens over text and speaker, ignores gaps', () => {
    expect(searchItems(items, '알파')).toEqual([0, 4]);
    expect(searchItems(items, '알파 일정표')).toEqual([4]);
    expect(searchItems(items, '김하늘')).toEqual([1]);
    expect(searchItems(items, '   ')).toEqual([]);
    expect(searchItems(items, 'zzz')).toEqual([]);
  });

  it('highlightRanges are sorted and non-overlapping', () => {
    expect(highlightRanges('알파 알파', '알파')).toEqual([[0, 2], [3, 5]]);
    expect(highlightRanges('abcdef', 'abc cd')).toEqual([[0, 4]]);
    expect(highlightRanges('ABC', 'b')).toEqual([[1, 2]]);
    expect(highlightRanges('abc', '')).toEqual([]);
  });
});

describe('nearestItemIndex', () => {
  const items = buildTranscriptItems(T);
  it('finds the last utterance at or before the time', () => {
    expect(nearestItemIndex(items, 0)).toBe(0);
    expect(nearestItemIndex(items, 5)).toBe(0);
    expect(nearestItemIndex(items, 41)).toBe(1);
    expect(nearestItemIndex(items, 70)).toBe(1); // inside the gap: previous utterance
    expect(nearestItemIndex(items, 9999)).toBe(4);
    expect(nearestItemIndex([], 5)).toBe(0);
  });
});

describe('selection', () => {
  it('selectionText renders sorted unique lines', () => {
    expect(selectionText(T, [3, 0, 3])).toBe('[00:00:05] 화자 1: 알파 출시 일정부터 이야기해 볼까요.\n[00:02:10] 화자 1: 알파 일정표도 갱신해 주세요.');
  });

  it('selectionForGpt replaces the full-transcript heading (pins the share module wording)', async () => {
    const vault = new FakeVault();
    const r = await writeMeetingNotes(vault, 'R2P', makeInput());
    const doc = parseMeetingNote(r.meetingPath, (await vault.read(r.meetingPath)) as string);
    const text = selectionForGpt(doc, T, [1]);
    expect(text).toContain(SELECTION_HEADING);
    expect(text).not.toContain('## 전사 전문');
    expect(text).toContain('[00:00:40] 김하늘: 1월 둘째 주가 가능합니다.');
    expect(text).not.toContain('알파 출시');
  });
});
