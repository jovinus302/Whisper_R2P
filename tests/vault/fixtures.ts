import type { MeetingMeta, Transcript } from '../../src/types';
import { newAction } from '../../src/vault/actions';
import type { MeetingSummary, WriteMeetingInput } from '../../src/vault/model';
import { emptySummary } from '../../src/vault/summaryMarkdown';

/** Invented content only: fictional people (홍길동/김철수/김하늘/이바다) and a made-up project (알파). */
export const NOW = new Date(2026, 10, 30, 16, 30, 0);

export const META: MeetingMeta = {
  title: '주간회의',
  date: '2026-11-30',
  startTime: '14:00',
  durationMin: 74,
  project: '알파',
  attendees: ['김하늘', '이바다'],
  sourceFile: 'Voice 001.m4a',
  fingerprint: 'fp-0001',
};

export const TRANSCRIPT: Transcript = {
  utterances: [
    { startSec: 5, speaker: '김하늘', text: '알파 출시 일정부터 이야기해 볼까요.' },
    { startSec: 40, speaker: '이바다', text: '1월 둘째 주가 가능합니다.' },
    { startSec: 90, speaker: null, text: '견적서는 제가 보내겠습니다.' },
  ],
  durationSec: 4452,
  model: 'gemini/gemini-3.5-flash',
  source: 'gateway',
  gaps: [],
};

export function makeSummary(over: Partial<MeetingSummary> = {}): MeetingSummary {
  return {
    ...emptySummary(),
    summary: ['알파 출시 일정을 논의했다.'],
    decisions: [{ text: '베타 출시는 1월로 확정', decidedBy: '이바다', timestamps: [40] }],
    actionItems: [
      newAction({ task: '견적서 발송', owner: '홍길동', due: '2026-12-05', timestamps: [90] }),
      newAction({ task: '일정표 갱신', owner: '김하늘', ownerInferred: true }),
    ],
    topics: [{ title: '출시 일정', timestamps: [5], points: [{ speaker: '이바다', text: '1월 둘째 주 가능', timestamps: [40] }] }],
    openQuestions: ['베타 사용자 수는?'],
    attendeesDetected: ['김하늘', '이바다'],
    ...over,
  };
}

export function makeInput(over: Partial<WriteMeetingInput> = {}): WriteMeetingInput {
  return {
    meta: META,
    transcript: TRANSCRIPT,
    summary: makeSummary(),
    summaryModel: 'gpt-5.4',
    summaryFailure: null,
    project: '알파',
    reprocessPath: null,
    force: false,
    people: ['김하늘'],
    saveTranscript: true,
    now: NOW,
    ...over,
  };
}

export const ROOT = 'R2P';
export const MEETING_NAME = '2026-11-30 1400 주간회의';
export const MEETING_PATH = `R2P/Meetings/2026/11/${MEETING_NAME}.md`;
export const TRANSCRIPT_PATH = `R2P/Transcripts/2026/11/${MEETING_NAME} (transcript).md`;
