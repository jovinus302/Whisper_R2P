import { describe, expect, it } from 'vitest';
import {
  PRIOR_RATIO,
  PRIOR_SEGMENT_SEC,
  SAVE_SEC,
  SUMMARIZE_SEC,
  estimateRemainingSec,
  formatClock,
  formatDuration,
  onSegmentEvent,
  overallFraction,
  perSegmentSec,
  stepOf,
} from '../../src/ui/logic/progress';

const base = { segmentCount: 4, segmentIndex: 0, observedSegSec: [], segmentAudioSec: 900, sinceStepStartSec: 0, includeSummarize: true };

describe('stepOf', () => {
  it('maps stages to the four visible steps', () => {
    expect(stepOf('inspect', null)).toBe('split');
    expect(stepOf('plan', 'split')).toBe('split');
    expect(stepOf('transcribe', 'split')).toBe('transcribe');
    expect(stepOf('stitch', 'transcribe')).toBe('transcribe');
    expect(stepOf('summarize', 'transcribe')).toBe('summarize');
    expect(stepOf('write', 'summarize')).toBe('save');
    expect(stepOf('context', 'save')).toBe('save');
    expect(stepOf('review', 'save')).toBe('save');
  });
  it('done keeps the transcribe step before the summary and means saved after it', () => {
    expect(stepOf('done', 'transcribe')).toBe('transcribe');
    expect(stepOf('done', 'save')).toBe('save');
    expect(stepOf('done', 'summarize')).toBe('save');
  });
});

describe('estimateRemainingSec', () => {
  it('is null while splitting', () => {
    expect(estimateRemainingSec({ ...base, step: 'split' })).toBeNull();
  });
  it('uses the audio length heuristic first', () => {
    const per = 900 * PRIOR_RATIO;
    expect(estimateRemainingSec({ ...base, step: 'transcribe' })).toBeCloseTo(per * 4 + SUMMARIZE_SEC + SAVE_SEC);
  });
  it('falls back to a flat guess without audio length', () => {
    expect(perSegmentSec({ observedSegSec: [], segmentAudioSec: null })).toBe(PRIOR_SEGMENT_SEC);
  });
  it('switches to the median of observed segment times', () => {
    expect(perSegmentSec({ observedSegSec: [40, 100, 60], segmentAudioSec: 900 })).toBe(60);
    const r = estimateRemainingSec({ ...base, step: 'transcribe', segmentIndex: 1, observedSegSec: [60, 60], sinceStepStartSec: 20 });
    expect(r).toBeCloseTo(40 + 60 * 2 + SUMMARIZE_SEC + SAVE_SEC);
  });
  it('never goes negative and keeps a share of the running segment', () => {
    const r = estimateRemainingSec({ ...base, step: 'transcribe', segmentIndex: 3, observedSegSec: [60], sinceStepStartSec: 500, includeSummarize: false });
    expect(r).toBeCloseTo(12 + SAVE_SEC);
  });
  it('grows sensibly when the segment count grows mid-run', () => {
    const a = estimateRemainingSec({ ...base, step: 'transcribe', segmentIndex: 1, segmentCount: 4, observedSegSec: [60] })!;
    const b = estimateRemainingSec({ ...base, step: 'transcribe', segmentIndex: 1, segmentCount: 6, observedSegSec: [60] })!;
    expect(b - a).toBeCloseTo(120);
  });
  it('summarize and save steps', () => {
    expect(estimateRemainingSec({ ...base, step: 'summarize', sinceStepStartSec: 100 })).toBe(10 + SAVE_SEC);
    expect(estimateRemainingSec({ ...base, step: 'save', sinceStepStartSec: 100 })).toBe(5);
  });
});

describe('overallFraction', () => {
  it('is monotonic over a run and stays below 1', () => {
    const seq = [
      overallFraction('split', 0, 0, 'recording'),
      overallFraction('transcribe', 0, 4, 'recording', 0),
      overallFraction('transcribe', 0, 4, 'recording', 0.5),
      overallFraction('transcribe', 1, 4, 'recording', 0),
      overallFraction('transcribe', 3, 4, 'recording', 1),
      overallFraction('summarize', 3, 4, 'recording', 0.5),
      overallFraction('save', 3, 4, 'recording', 1),
    ];
    for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThanOrEqual(seq[i - 1]);
    expect(seq[seq.length - 1]).toBeLessThan(1);
  });
  it('pasted runs start at the summary', () => {
    expect(overallFraction('summarize', 0, 0, 'pasted', 0)).toBe(0);
    expect(overallFraction('save', 0, 0, 'pasted', 0)).toBeCloseTo(0.85);
  });
});

describe('formatters', () => {
  it('formatDuration', () => {
    expect(formatDuration(30)).toBe('1분 미만');
    expect(formatDuration(240)).toBe('약 4분');
    expect(formatDuration(4200)).toBe('약 1시간 10분');
    expect(formatDuration(7200)).toBe('약 2시간');
  });
  it('formatClock is re-exported', () => {
    expect(formatClock(3729)).toBe('1:02:09');
  });
});

describe('onSegmentEvent', () => {
  it('observes a segment when the next one starts', () => {
    let r = onSegmentEvent(null, { segmentIndex: 0 }, 10);
    expect(r.observed).toBeNull();
    r = onSegmentEvent(r.timer, { segmentIndex: 1 }, 70);
    expect(r.observed).toBe(60);
  });
  it('does not observe retried or split segments, nor ones that overlapped background time', () => {
    let r = onSegmentEvent(null, { segmentIndex: 0 }, 0);
    r = onSegmentEvent(r.timer, { segmentIndex: 0, note: 'retry' }, 50);
    expect(r.observed).toBeNull();
    r = onSegmentEvent(r.timer, { segmentIndex: 1 }, 120);
    expect(r.observed).toBeNull();
    r = onSegmentEvent(r.timer, { segmentIndex: 2 }, 180, 25);
    expect(r.observed).toBeNull();
    r = onSegmentEvent(r.timer, { segmentIndex: 3 }, 240);
    expect(r.observed).toBe(60);
  });
});
