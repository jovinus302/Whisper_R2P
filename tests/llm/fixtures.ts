import { DEFAULT_SETTINGS } from '../../src/types';
import type { MeetingMeta, Transcript } from '../../src/types';
import { notesConfigFromSettings } from '../../src/vault';
import type { NotesConfig, SelectedContext } from '../../src/vault';

/** Invented Korean fixtures only (projects 알파/베타, people 김하늘/이바다/박구름). */
export function makeTranscript(): Transcript {
  return {
    utterances: [
      { startSec: 5, speaker: '화자1', text: '오늘은 알파 일정부터 보겠습니다.' },
      { startSec: 70, speaker: '김하늘', text: '베타 출시는 1월로 가기로 했습니다.' },
      { startSec: 130, speaker: '이바다', text: '집중하라는 건 범위를 줄이라는 게 아니라 더 잘할 곳을 정하라는 뜻이에요.' },
      { startSec: 200, speaker: '화자1', text: '그럼 제가 금요일까지 초안을 정리할게요.' },
    ],
    durationSec: 600,
    model: 'fake-model',
    source: 'gateway',
    gaps: [],
  };
}

export function makeMeta(over: Partial<MeetingMeta> = {}): MeetingMeta {
  return {
    title: '주간회의',
    date: '2026-11-30',
    startTime: '14:00',
    durationMin: 10,
    attendees: [],
    fingerprint: 'fp-1',
    sourceFile: 'rec 001.m4a',
    ...over,
  };
}

/** The review stage is off here (it adds a model call); review tests switch it on explicitly. */
export function makeCfg(over: Partial<NotesConfig> = {}): NotesConfig {
  return notesConfigFromSettings({ ...DEFAULT_SETTINGS }, { reviewIntel: { enabled: false, myProjects: [] }, ...over });
}

export function makeSelected(over: Partial<SelectedContext> = {}): SelectedContext {
  return {
    project: '알파',
    isUnsorted: false,
    profile: '',
    state: '',
    openActions: [],
    glossary: '',
    recentMeetings: [],
    people: ['김하늘', '이바다'],
    projects: ['알파', '베타'],
    trimmed: [],
    chars: 0,
    ...over,
  };
}

/** A schema-valid summary JSON as the model returns it. */
export function rawSummaryJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    topics: [
      {
        title: '출시 일정',
        timestamps: ['00:01:10'],
        points: [{ speaker: '김하늘', text: '베타 출시는 1월로 진행', timestamps: ['00:01:10'] }],
      },
    ],
    clarifications: [
      {
        speaker: '이바다',
        not_this: '범위를 줄이라는 뜻',
        but_this: '더 잘할 곳을 정하라는 뜻',
        timestamps: ['00:02:10'],
      },
    ],
    decisions: [{ text: '베타 출시는 1월로 한다', decided_by: '김하늘', timestamps: ['00:01:10'] }],
    action_items: [
      { task: '초안 정리', owner: '화자1', owner_inferred: true, due: '2026-12-04', timestamps: ['00:03:20'] },
    ],
    open_questions: ['알파 예산은 언제 확정되나'],
    follow_ups: ['다음 주 월요일 점검'],
    corrections: [],
    summary: ['베타 출시를 1월로 정했다.', '집중은 범위 축소가 아니라 선택의 문제로 정리했다.'],
    attendees_detected: ['김하늘', '이바다'],
    new_people: ['이바다'],
    new_project: null,
    meeting_title: '베타 출시 일정 점검',
    meeting_kind: '',
    meeting_kind_confidence: 'low',
    ...over,
  };
}
