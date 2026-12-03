import { processPastedTranscript } from '../../src/app';
import { rawSummaryJson } from '../llm/fixtures';
import { makeDeps, routingLlm } from '../app/helpers';

export const SENTINEL = '절대로프롬프트에없어야하는문장';

export const richSummary = () =>
  rawSummaryJson({
    topics: [{ title: '출시 일정', timestamps: ['00:01:10'], points: [{ speaker: '화자 2', text: '베타는 1월', timestamps: ['00:01:10'] }] }],
    decisions: [
      { text: '베타 출시는 1월로 한다', decided_by: '화자 2', timestamps: ['00:01:10'] },
      { text: '예산은 다음 분기에 정한다', decided_by: null, timestamps: [] },
    ],
    action_items: [
      { task: '초안 정리', owner: '화자 1', owner_inferred: false, due: '2026-12-04', timestamps: ['00:03:20'] },
      { task: '일정표 공유', owner: null, owner_inferred: false, due: null, timestamps: [] },
    ],
    summary: ['베타 출시를 1월로 정했다.', '예산은 미뤘다.', '일정표는 이번 주에 공유한다.'],
    meeting_title: '출시 일정 점검',
  });

export interface SeedOpts {
  project?: string;
  transcript?: string;
  summary?: () => unknown;
}

/** A filed meeting with a structured summary and two speakers (synthetic content only). */
export async function seed(o: SeedOpts = {}) {
  const r = routingLlm({ summary: o.summary ?? richSummary });
  const made = makeDeps(r.llm);
  const res = await processPastedTranscript(made.deps, {
    text:
      o.transcript ??
      [
        '화자 1 00:05\n일정부터 확인하겠습니다 오늘은 충분히.',
        `화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.`,
        '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
        `화자 2 03:00\n${SENTINEL}`,
      ].join('\n\n'),
    title: '',
    project: o.project ?? '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  return { ...made, routing: r, meetingPath: res.notePath };
}

import type { RawAssistantAction } from '../../src/assistant/actions';
import { proposeAssistantActions } from '../../src/assistant/propose';
import type { AppDeps } from '../../src/app';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';

export const raw = (type: RawAssistantAction['type'], over: Partial<RawAssistantAction> = {}): RawAssistantAction => ({
  type,
  ref: null,
  text: null,
  owner: null,
  due: null,
  wrong: null,
  right: null,
  category: null,
  project: null,
  why: '이유',
  ...over,
});

/** Runs the proposal call against a FakeLlm that answers with `actions`. */
export async function proposeWith(
  deps: AppDeps,
  meetingPath: string | null,
  instruction: string,
  actions: RawAssistantAction[],
  history: Parameters<typeof proposeAssistantActions>[1]['history'] = [],
) {
  const llm = new FakeLlm([jsonResult({ reply: '이해했습니다.', actions })]);
  return proposeAssistantActions({ ...deps, llm }, { meetingPath, instruction, history });
}
