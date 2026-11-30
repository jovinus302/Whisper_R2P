import { describe, expect, it } from 'vitest';
import { inferSpeakerMapping, sameTranscript } from '../../src/context/speakerMap';
import { renameSpeakers } from '../../src/transcript';
import type { Transcript } from '../../src/types';

const T = (utterances: Array<[number, string | null, string]>): Transcript => ({
  utterances: utterances.map(([startSec, speaker, text]) => ({ startSec, speaker, text })),
  durationSec: 600,
  model: 'm',
  source: 'gateway',
  gaps: [],
});

const named = T([
  [5, '김하늘', '오늘 안건은 알파 일정입니다 길게 말합니다'],
  [40, '이바다', '베타 출시는 1월로 가야 합니다 길게 말합니다'],
  [90, '김하늘', '그럼 그렇게 확정하죠 길게 말합니다'],
  [140, '이바다', '일정표는 제가 공유하겠습니다 길게 말합니다'],
]);

describe('inferSpeakerMapping', () => {
  it('maps identical labels back to names', () => {
    const next = T(named.utterances.map((u) => [u.startSec, u.speaker === '김하늘' ? '화자1' : '화자2', u.text]));
    const m = inferSpeakerMapping(named, next);
    expect(m.map).toEqual({ 화자1: '김하늘', 화자2: '이바다' });
    expect(m.unmatchedNames).toEqual([]);
    expect(sameTranscript(named, renameSpeakers(next, m.map))).toBe(true);
  });

  it('follows permuted labels by timing', () => {
    const next = T(named.utterances.map((u) => [u.startSec + 1, u.speaker === '김하늘' ? '화자2' : '화자1', u.text + ' 다시']));
    expect(inferSpeakerMapping(named, next).map).toEqual({ 화자2: '김하늘', 화자1: '이바다' });
  });

  it('leaves a low-share label unmapped and reports the unmatched name', () => {
    const next = T([
      [5, '화자1', '가'.repeat(30)],
      [40, '화자1', '나'.repeat(30)],
      [90, '화자1', '다'.repeat(30)],
      [140, '화자1', '라'.repeat(30)],
    ]);
    // the single label spans both people: 50/50, below the 0.6 share
    const m = inferSpeakerMapping(named, next);
    expect(m.map).toEqual({});
    expect(m.unmatchedNames.sort()).toEqual(['김하늘', '이바다']);
  });

  it('keeps the mapping injective', () => {
    const next = T([
      [5, '화자1', '가'.repeat(40)],
      [40, '화자2', '나'.repeat(10)],
      [60, '화자2', '나'.repeat(10)],
      [90, '화자1', '다'.repeat(40)],
      [100, '화자2', '라'.repeat(10)],
    ]);
    const m = inferSpeakerMapping(named, next);
    expect(new Set(Object.values(m.map)).size).toBe(Object.values(m.map).length);
  });

  it('gives an empty map when the previous transcript only has labels', () => {
    const labels = T(named.utterances.map((u) => [u.startSec, u.speaker === '김하늘' ? '화자1' : '화자2', u.text]));
    const m = inferSpeakerMapping(labels, labels);
    expect(m).toEqual({ map: {}, unmatchedNames: [] });
  });

  it('sameTranscript is false for changed text', () => {
    const other = T(named.utterances.map((u) => [u.startSec, u.speaker, u.text + '!']));
    expect(sameTranscript(named, other)).toBe(false);
  });
});
