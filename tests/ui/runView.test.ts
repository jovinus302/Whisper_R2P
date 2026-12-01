import { describe, expect, it } from 'vitest';
import type { RunOutcome, RunSnapshot } from '../../src/ui/logic/runTypes';
import { etaText, gapNote, outcomeHeadline, statusText } from '../../src/ui/logic/runView';

const snap = (o: Partial<RunSnapshot>): RunSnapshot => ({
  kind: 'recording',
  title: 't',
  fileName: 'f.m4a',
  phase: 'running',
  step: 'transcribe',
  stage: 'transcribe',
  segmentIndex: 2,
  segmentCount: 5,
  note: null,
  grew: false,
  elapsedSec: 0,
  remainingSec: 240,
  fraction: 0.3,
  hiddenSecLast: 0,
  waitingBackground: false,
  resumed: false,
  targetPath: null,
  outcome: null,
  ...o,
});

describe('statusText', () => {
  it('shows the stage and segment numbers', () => {
    expect(statusText(snap({}))).toBe('전사 중 · 구간 3/5');
    expect(statusText(snap({ step: 'summarize' }))).toContain('내용 정리 중');
    expect(statusText(snap({ step: 'save' }))).toBe('노트 저장 중');
  });
  it('shows retry and split notes', () => {
    expect(statusText(snap({ note: 'retry' }))).toBe('전사 중 · 구간 3/5 · 다시 시도 중');
    expect(statusText(snap({ note: 'split' }))).toBe('전사 중 · 구간 3/5 · 구간을 나눠 다시 처리 중');
  });
  it('cancelling', () => {
    expect(statusText(snap({ phase: 'cancelling' }))).toContain('취소하는 중');
  });
});

describe('etaText', () => {
  it('formats or says it is still calculating', () => {
    expect(etaText({ remainingSec: 240 })).toBe('약 4분 남음');
    expect(etaText({ remainingSec: null })).toBe('남은 시간 계산 중');
  });
});

describe('outcomeHeadline', () => {
  const final = {} as never;
  it('covers every outcome', () => {
    const done = { type: 'done', notePath: 'p', title: 't', final, segmentCount: 1, resumed: false, reprocessed: null, parseWarnings: [], gaps: [] } satisfies RunOutcome;
    expect(outcomeHeadline(done)).toBe('회의 노트를 만들었습니다');
    expect(outcomeHeadline({ ...done, reprocessed: 'update' })).toBe('기존 노트를 새 결과로 고쳤습니다');
    expect(outcomeHeadline({ type: 'duplicate', notePath: 'p' })).toBe('이미 처리한 녹음입니다.');
    expect(outcomeHeadline({ type: 'locked', notePath: 'p' })).toBe('검토 완료로 표시된 노트라 바꾸지 않았습니다.');
    expect(outcomeHeadline({ type: 'partial', failed: [{ index: 1, error: 'x' }], segmentCount: 3 })).toContain('구간 2');
    expect(outcomeHeadline({ type: 'cancelled' })).toContain('중단');
    expect(outcomeHeadline({ type: 'aborted' })).toContain('구간 설정');
    expect(outcomeHeadline({ type: 'error', error: 1 })).toContain('처리하지 못했습니다');
    expect(outcomeHeadline(null)).toBe('');
  });
});

describe('gapNote', () => {
  it('words quality warnings and failures for the user', () => {
    expect(gapNote({ startSec: 720, endSec: 900, reason: '이 구간의 전사가 중간에 끊겼을 수 있습니다' }).text).toBe('12:00–15:00 구간이 잘렸을 수 있습니다');
    expect(gapNote({ startSec: 0, endSec: 60, reason: '이 구간의 전사 형식이 깨져 일부가 빠졌을 수 있습니다' }).kind).toBe('collapsed');
    expect(gapNote({ startSec: 0, endSec: 60, reason: 'segment 1 has no transcript' }).kind).toBe('failed');
  });
});
