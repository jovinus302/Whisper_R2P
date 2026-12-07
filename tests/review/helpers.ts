import type { ChatRequest, ChatResult, LlmClient, Transcript } from '../../src/types';
import type { NotesConfig } from '../../src/vault';
import type { ReviewSignal, SignalNoteData } from '../../src/review';
import { jsonResult } from '../llm/fakeLlm';
import { makeCfg, rawSummaryJson } from '../llm/fixtures';

/** Invented content only (projects 알파/베타/감마, people 김하늘/박리뷰). */
export const ROOT = 'R2P';
export const NOW = new Date(2026, 10, 30, 15, 0, 0);

export function reviewCfg(myProjects: string[] = [], over: Partial<NotesConfig> = {}): NotesConfig {
  return makeCfg({ rootFolder: ROOT, autoCreateProject: false, reviewIntel: { enabled: true, myProjects }, ...over });
}

export function reviewTranscript(): Transcript {
  return {
    utterances: [
      { startSec: 10, speaker: '김하늘', text: '알파 데모를 먼저 보여드리겠습니다.' },
      { startSec: 70, speaker: '박리뷰', text: '성공 지표가 아직 정의되지 않은 것 같네요.' },
      { startSec: 130, speaker: '화자3', text: '데이터 품질은 어떻게 검증했나요?' },
      { startSec: 200, speaker: '김하늘', text: '다음 주까지 지표를 정리하겠습니다.' },
    ],
    durationSec: 600,
    model: 'fake-model',
    source: 'gateway',
    gaps: [],
  };
}

export function rawSignal(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    speaker: '박리뷰',
    kind: 'concern',
    statement: '성공 지표가 정의되지 않았다',
    criterion: '성공 지표',
    scope: 'general',
    quote: '성공 지표가 아직 정의되지 않은',
    timestamp: '00:01:10',
    ...over,
  };
}

export function extraction(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    speakers: [
      { label: '김하늘', role: 'presenter' },
      { label: '박리뷰', role: 'reviewer' },
      { label: '화자3', role: 'reviewer' },
    ],
    signals: [
      rawSignal(),
      rawSignal({
        speaker: '화자3',
        kind: 'question',
        statement: '데이터 품질 검증 방법이 불분명하다',
        criterion: '데이터 품질',
        scope: 'general',
        quote: '데이터 품질은 어떻게 검증했나요',
        timestamp: '00:02:10',
      }),
      rawSignal({ kind: 'direction', statement: '알파 데모 화면 순서를 바꿔라', criterion: '데모 구성', scope: 'specific', quote: null, timestamp: null }),
    ],
    new_criteria: [
      { name: '성공 지표', definition: '성공을 판단할 지표가 정의되어 있는가' },
      { name: '데이터 품질', definition: '데이터가 검증되었는가' },
      { name: '데모 구성', definition: '데모가 핵심을 보여 주는가' },
    ],
    ...over,
  };
}

export const emptyExtraction = { speakers: [], signals: [], new_criteria: [] };

export function insightsJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    insights: [
      {
        importance: 'high',
        title: '성공 지표부터 정하기',
        signal_ids: [],
        other_review: '알파 리뷰에서 성공 지표가 없다고 지적받았다',
        why_applies: '베타도 출시 기준 지표가 없다',
        recommended_response: '다음 리뷰 전에 지표 초안을 만든다',
      },
    ],
    expected_questions: ['베타의 성공 지표는 무엇인가요?'],
    ...over,
  };
}

export interface RouteBehavior {
  summary?: () => unknown | Error;
  context?: () => unknown | Error;
  signals?: (req: ChatRequest) => unknown | Error;
  insights?: (req: ChatRequest) => unknown | Error;
  outcome?: (req: ChatRequest) => unknown | Error;
  preReview?: (req: ChatRequest) => unknown | Error;
}

/** Routes by schema name; every call is recorded. Unrouted schemas throw. */
export function routeLlm(b: RouteBehavior = {}): { llm: LlmClient; calls: ChatRequest[]; names: () => string[] } {
  const calls: ChatRequest[] = [];
  const reply = (v: unknown | Error): ChatResult => {
    if (v instanceof Error) throw v;
    return jsonResult(v);
  };
  const llm: LlmClient = {
    async chat(req) {
      calls.push(req);
      switch (req.jsonSchema?.name) {
        case 'meeting_summary':
          return reply(b.summary ? b.summary() : rawSummaryJson());
        case 'context_update':
          return reply(b.context ? b.context() : { resolved: [], updated: [], new_state: '상태' });
        case 'review_signals':
          return reply(b.signals ? b.signals(req) : emptyExtraction);
        case 'review_insights':
          return reply(b.insights ? b.insights(req) : { insights: [], expected_questions: [] });
        case 'review_outcome':
          return reply(b.outcome ? b.outcome(req) : { matched: [], summary: '' });
        case 'pre_review':
          if (!b.preReview) throw new Error('no pre-review behavior');
          return reply(b.preReview(req));
        default:
          throw new Error(`unrouted schema ${req.jsonSchema?.name}`);
      }
    },
  };
  return { llm, calls, names: () => calls.map((c) => c.jsonSchema?.name ?? '?') };
}

export function userText(req: ChatRequest): string {
  return req.messages
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
}

/** Signal ids listed in a prompt (`- [rs-...]`). */
export function idsIn(text: string): string[] {
  return [...text.matchAll(/\[(rs-[a-z0-9]+-\d+)\]/g)].map((m) => m[1]);
}

export function signal(over: Partial<ReviewSignal> = {}): ReviewSignal {
  return {
    id: 'rs-abc-1',
    speaker: '박리뷰',
    role: 'reviewer',
    kind: 'concern',
    statement: '성공 지표가 정의되지 않았다',
    criterion: '성공 지표',
    scope: 'general',
    quote: '성공 지표가 아직 정의되지 않은',
    timestamp: 70,
    verified: true,
    ...over,
  };
}

export function signalNote(over: Partial<SignalNoteData> = {}): SignalNoteData & { name: string } {
  const meeting = over.meeting ?? '2026-11-30 1400 알파 리뷰';
  return {
    meeting,
    project: '알파',
    date: meeting.slice(0, 10),
    title: '알파 리뷰',
    model: 'sum-model',
    updated: '2026-11-30T15:00:00',
    criteria: [{ name: '성공 지표', definition: '성공을 판단할 지표가 있는가' }],
    signals: [signal()],
    ...over,
    name: `${meeting} (리뷰 신호)`,
  };
}
