import { describe, expect, it } from 'vitest';
import type { RunOutcome, RunSnapshot } from '../../src/ui/logic/runTypes';
import { countdownText, etaText, gapNote, outageGaveUpText, outageText, outcomeHeadline, projectOutcomeText, speakersPendingText, statusText } from '../../src/ui/logic/runView';

const snap = (o: Partial<RunSnapshot>): RunSnapshot => ({
  kind: 'recording',
  minutes: false,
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
  outage: null,
  voice: null,
  outageGaveUpMin: null,
  resumed: false,
  targetPath: null,
  outcome: null,
  ...o,
});

describe('statusText', () => {
  it('shows the speaker-matching progress', () => {
    expect(statusText(snap({ stage: 'speakers', voice: { done: 12, total: 80 } }))).toBe('화자 맞추는 중 (12/80)');
    expect(statusText(snap({ stage: 'speakers', voice: { done: 0, total: 0 } }))).toBe('화자 맞추는 중 (목소리 모델 준비)');
  });
  it('shows the stage and segment numbers', () => {
    expect(statusText(snap({}))).toBe('전사 중 · 구간 3/5');
    expect(statusText(snap({ step: 'summarize' }))).toContain('내용 정리 중');
    expect(statusText(snap({ step: 'save' }))).toBe('노트 저장 중');
    expect(statusText(snap({ step: 'save', stage: 'review' }))).toBe('리뷰 신호 분석 중');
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
    const done = { type: 'done', notePath: 'p', title: 't', titleAuto: false, final, segmentCount: 1, resumed: false, reprocessed: null, parseWarnings: [], gaps: [], termFixCount: 0 } satisfies RunOutcome;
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

describe('waiting for an unavailable server', () => {
  const o = { kind: 'server' as const, status: 503, attempt: 3, retryInSec: 120, probing: false, paused: false, giveUpInSec: 3000 };
  it('says what happens next, with a countdown and the attempt number', () => {
    expect(outageText(o)).toBe('서버가 일시적으로 응답하지 않습니다 (503). 2분 뒤 자동으로 다시 시도합니다 · 3번째 시도');
    expect(outageText({ ...o, retryInSec: 45.2 })).toContain('46초 뒤');
    expect(outageText({ ...o, retryInSec: 0 })).toContain('서버 상태를 확인하는 중');
    expect(outageText({ ...o, probing: true })).toContain('서버 상태를 확인하는 중');
    expect(outageText({ ...o, paused: true })).toContain('앱으로 돌아오면');
    expect(outageText({ ...o, kind: 'network', status: null })).toContain('서버에 연결하지 못했습니다');
    expect(outageText({ ...o, kind: 'rate_limited', status: 429 })).toContain('(429)');
    expect([0, 59, 60, 90, 3600, 5400].map(countdownText)).toEqual(['0초', '59초', '1분', '1분 30초', '1시간', '1시간 30분']);
    expect(outageGaveUpText(60)).toContain('60분');
    expect(outageGaveUpText(60)).toContain('이어서 처리');
  });
  it('is the status line while waiting', () => {
    expect(statusText(snap({ outage: o }))).toContain('2분 뒤 자동으로 다시 시도합니다');
  });
});

describe('projectOutcomeText', () => {
  const base = { isNew: false, confidence: null, reason: '' } as const;
  it('names the project and how it was chosen', () => {
    expect(projectOutcomeText({ ...base, project: '알파', method: 'meta' })).toBe('프로젝트: 알파');
    expect(projectOutcomeText({ ...base, project: '알파', method: 'llm' })).toBe('프로젝트: 알파 (자동)');
    expect(projectOutcomeText({ ...base, project: '감마', isNew: true, method: 'llm', autoCreated: true })).toBe('프로젝트: 감마 (자동 · 새로 만듦)');
    expect(projectOutcomeText({ ...base, project: 'Unsorted', method: 'fallback' })).toBe('프로젝트: 미분류');
    expect(projectOutcomeText({ ...base, project: 'Unsorted', method: 'llm', suggestedProject: '델타' })).toBe('프로젝트: 미분류 · 추천: 델타');
  });
});

describe('speakersPendingText', () => {
  it('names the count and the follow-up depending on the setting', () => {
    expect(speakersPendingText(2, true)).toBe('화자 2명이 아직 이름 없이 요약됐습니다. 화자 이름을 지정하면 요약을 한 번 다시 만듭니다.');
    expect(speakersPendingText(3, false)).toBe('화자 3명이 아직 이름 없이 요약됐습니다. 화자 이름을 지정한 뒤 요약 탭에서 다시 만들 수 있습니다.');
  });
});
