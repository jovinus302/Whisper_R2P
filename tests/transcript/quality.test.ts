import { describe, expect, it } from 'vitest';
import { assessSegment, clipSeconds } from '../../src/transcript/quality';
import type { SegmentPlanItem, Utterance } from '../../src/types';

const item = (len: number, lead = 0): SegmentPlanItem => ({
  index: 1,
  startSec: 100,
  endSec: 100 + len,
  leadOverlapSec: lead,
  firstFrame: 0,
  lastFrame: 1,
});
/** A turn every `every` s starting at 0 and not after `until` s. */
const turns = (until: number, every = 20, chars = 60): Utterance[] =>
  Array.from({ length: Math.floor(until / every) + 1 }, (_, i) => ({
    startSec: i * every,
    speaker: `화자${(i % 2) + 1}`,
    text: uniq(i, chars),
  })).filter((u) => u.startSec <= until);
/** Distinct text per index (a real transcript never repeats itself, which the `repeated` check relies on). */
const uniq = (i: number, n: number): string => Array.from({ length: n }, (_, j) => String.fromCharCode(0xac00 + ((i * 131 + j * 17 + ((i * j) % 7)) % 2000))).join('');
const noQuiet = { tailQuiet: false };

describe('assessSegment', () => {
  it('a clean 900 s result (a turn every 20 s) has no flags', () => {
    const q = assessSegment({ utterances: turns(890), finishReason: 'stop' }, item(900), noQuiet);
    expect(q.flags).toEqual([]);
    expect(q.finishReason).toBe('stop');
    expect(q.utterancesPerMin).toBeCloseTo(3, 0);
  });

  it('counts the repeated lead in the clip length', () => {
    expect(clipSeconds(item(900, 8))).toBe(908);
    expect(assessSegment({ utterances: turns(880) }, item(900, 8), noQuiet).tailGapSec).toBeCloseTo(28, 5);
  });

  it('truncated at its tail-gap boundary (max(60 s, 10 % of the clip))', () => {
    // D = 900: the allowed gap is 90 s; padding keeps the other rules quiet
    const at = (gap: number) => assessSegment({ utterances: [...turns(300, 20, 200), { startSec: 900 - gap, speaker: '화자1', text: uniq(999, 200) }] }, item(900), noQuiet);
    expect(at(89).flags).toEqual([]);
    expect(at(91).flags).toEqual(['truncated']);
    // D = 300: the 60 s floor applies (10 % would be only 30 s)
    const short = (gap: number) => assessSegment({ utterances: turns(300 - gap, 10) }, item(300), noQuiet);
    expect(short(55).flags).toEqual([]);
    expect(short(65).flags).toEqual(['truncated']);
  });

  it('a quiet tail suppresses truncated, a finish reason of length does not care', () => {
    const cut = turns(500, 10);
    expect(assessSegment({ utterances: cut }, item(900), { tailQuiet: true }).flags).toEqual([]);
    expect(assessSegment({ utterances: cut }, item(900), noQuiet).flags).toEqual(['truncated']);
    expect(assessSegment({ utterances: turns(890), finishReason: 'length' }, item(900), { tailQuiet: true }).flags).toEqual(['truncated']);
  });

  it('flat recordings only flag a gap above 20 % of the clip', () => {
    const o = { tailQuiet: true, flat: true };
    expect(assessSegment({ utterances: turns(780) }, item(900), o).flags).toEqual([]); // 120 s gap = 13 %
    expect(assessSegment({ utterances: turns(700) }, item(900), o).flags).toEqual(['truncated']); // 200 s = 22 %
  });

  it('collapsed: too few utterances per minute (boundary 0.5/min)', () => {
    // D = 600 s = 10 min: 4 utterances = 0.4/min, 5 = 0.5/min; long texts keep chars/min above the floor
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ startSec: 560 + i, speaker: '화자1', text: 'ㄱ'.repeat(700) }));
    expect(assessSegment({ utterances: mk(4) }, item(600), noQuiet).flags).toContain('collapsed');
    expect(assessSegment({ utterances: mk(5) }, item(600), noQuiet).flags).not.toContain('collapsed');
  });

  it('collapsed: one block holds most of the text (only for clips of 180 s or more)', () => {
    const clip = (D: number): Utterance[] => {
      const rest = Array.from({ length: Math.floor(D / 20) }, (_, i) => ({ startSec: 10 + i * 20, speaker: '화자2', text: 'ㄴ'.repeat(40) }));
      const total = rest.reduce((n, u) => n + u.text.length, 0);
      return [{ startSec: 0, speaker: '화자1', text: 'ㄱ'.repeat(total * 3) }, ...rest]; // the block holds 75 % of the text
    };
    const long = assessSegment({ utterances: clip(200) }, item(200), noQuiet);
    expect(long.maxUtteranceShare).toBeGreaterThan(0.6);
    expect(long.flags).toContain('collapsed');
    expect(assessSegment({ utterances: clip(170) }, item(170), noQuiet).flags).not.toContain('collapsed');
    // just under the share limit: 0.55
    const under = clip(200);
    under[0] = { ...under[0], text: 'ㄱ'.repeat(Math.round((under.length - 1) * 40 * 1.2)) };
    expect(assessSegment({ utterances: under }, item(200), noQuiet).flags).not.toContain('collapsed');
  });

  it('collapsed: very little text for the clip length', () => {
    // D = 300 s: 7 short turns = 1.4/min but 10 chars each = 14 chars/min
    const us = Array.from({ length: 7 }, (_, i) => ({ startSec: 40 * i + 20, speaker: '화자1', text: 'ㄱ'.repeat(10) }));
    expect(assessSegment({ utterances: us }, item(300), noQuiet).flags).toContain('collapsed');
    expect(assessSegment({ utterances: us.slice(0, 2) }, item(100), noQuiet).flags).not.toContain('collapsed'); // under 120 s
  });

  it('a mostly quiet clip is never collapsed', () => {
    expect(assessSegment({ utterances: [] }, item(600), { tailQuiet: true, clipQuiet: true }).flags).toEqual([]);
    expect(assessSegment({ utterances: [] }, item(600), noQuiet).flags).toEqual(['truncated', 'collapsed']);
  });

  it('no utterances gives a tail gap of the whole clip', () => {
    const q = assessSegment({ utterances: [] }, item(400, 8), noQuiet);
    expect(q.tailGapSec).toBe(408);
    expect(q.utterancesPerMin).toBe(0);
    expect(q.charsPerMin).toBe(0);
    expect(q.maxUtteranceShare).toBe(0);
  });

  describe('repeated', () => {
    const loop = (n: number, every = 4): Utterance[] =>
      Array.from({ length: n }, (_, i) => ({ startSec: i * every, speaker: '화자1', text: '네 알겠습니다 그렇게 하겠습니다 감사합니다' }));
    it('fires on a looping reply (the same utterance again and again)', () => {
      expect(assessSegment({ utterances: loop(100) }, item(420), noQuiet).flags).toContain('repeated');
    });
    it('fires when most 20-character shingles repeat inside long utterances', () => {
      const chunk = uniq(5, 60);
      const us: Utterance[] = Array.from({ length: 12 }, (_, i) => ({ startSec: i * 25, speaker: '화자1', text: `${uniq(100 + i, 8)}${chunk}${chunk}` }));
      expect(assessSegment({ utterances: us }, item(300), noQuiet).flags).toContain('repeated');
    });
    it('fires on far too much text per minute', () => {
      const us: Utterance[] = Array.from({ length: 30 }, (_, i) => ({ startSec: i * 5, speaker: '화자1', text: uniq(i, 100) }));
      expect(assessSegment({ utterances: us }, item(150), noQuiet).flags).toContain('repeated');
    });
    it('does not fire on ordinary distinct speech, including a few repeated acknowledgements', () => {
      const us = turns(880, 8, 60);
      us[3].text = '네 알겠습니다 감사합니다';
      us[9].text = '네 알겠습니다 감사합니다';
      us[20].text = '네 알겠습니다 감사합니다';
      const q = assessSegment({ utterances: us, finishReason: 'stop' }, item(900), noQuiet);
      expect(q.flags).toEqual([]);
    });
    it('is not applied to clips under a minute', () => {
      expect(assessSegment({ utterances: loop(10, 2) }, item(40), noQuiet).flags).not.toContain('repeated');
    });
  });
});
