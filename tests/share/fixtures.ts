/** Shared invented fixtures for tests/share (no real names). */
import type { Transcript } from '../../src/types';
import type { AdviseInput, AnalysisEntry, MeetingDoc, ProjectContext } from '../../src/vault';
import type { AdviceChangeJson } from '../../src/share/changes';

export const transcript: Transcript = {
  utterances: [
    { startSec: 5, speaker: '김하늘', text: '알파 일정부터 확인하겠습니다.' },
    { startSec: 70, speaker: '이바다', text: '베타 출시는 1월로 가야 합니다.' },
    { startSec: 130, speaker: '김하늘', text: '그럼 그렇게 확정하죠, 이번 주 안에 일정표를 공유할게요.' },
  ],
  durationSec: 200,
  model: 'test',
  source: 'gateway',
  gaps: [],
};

export const analysis: AnalysisEntry = {
  id: 'an-20261130-1',
  origin: { kind: 'pasted', source: 'chatgpt', label: null },
  question: '이번 회의를 요약해줘',
  date: '2026-11-30T16:00:00',
  model: null,
  text: '## 요약\n- 베타 출시는 1월로 확정\n- 일정표는 이번 주 공유',
};

export function meetingDoc(over: Partial<MeetingDoc> = {}): MeetingDoc {
  return {
    path: 'R2P/Meetings/2026/11/2026-11-30 1400 주간회의.md',
    name: '2026-11-30 1400 주간회의',
    frontmatter: {
      date: '2026-11-30',
      start: '14:00',
      durationMin: 74,
      title: '주간회의',
      project: '알파',
      attendees: ['김하늘', '이바다'],
      titleAuto: false,
      projectAuto: false,
      meetingKind: null,
      meetingKindAuto: false,
      movingFrom: null,
      attendeesInferred: false,
      termFixes: [],
      transcript: null,
      sourceFile: null,
      fingerprint: null,
      transcription: null,
      summaryModel: 'gpt-test',
      status: 'auto',
      pipelineVersion: 1,
    },
    canonical: {
      origin: { kind: 'pipeline', model: 'gpt-test', at: '2026-11-30T15:00:00' },
      format: 'markdown',
      markdown: '## 요약\n- 알파 일정 점검',
      summary: null,
    },
    analyses: [analysis],
    history: [],
    transcriptPath: null,
    warnings: [],
    ...over,
  };
}

export const projectCtx: ProjectContext = {
  project: '알파',
  path: 'R2P/Projects/알파/알파.md',
  updated: '2026-11-29',
  lastMeeting: null,
  state: '알파는 베타 연동 대기 중',
  stateSource: null,
  stateHistory: [],
  decisions: [{ date: '2026-11-20', text: '주간 회의는 월요일에 한다', sourceNote: '2026-11-20 1000 킥오프', analysisId: null }],
  actions: [
    {
      id: 'a-20261120-1000-1',
      task: '일정표 공유',
      owner: '김하늘',
      ownerInferred: false,
      due: '2026-12-05',
      done: false,
      doneDate: null,
      timestamps: [],
      sourceNote: '2026-11-20 1000 킥오프',
      resolvedIn: null,
      history: [],
    },
    {
      id: 'a-20261120-1000-2',
      task: '이미 끝난 일',
      owner: null,
      ownerInferred: false,
      due: null,
      done: true,
      doneDate: '2026-11-25',
      timestamps: [],
      sourceNote: null,
      resolvedIn: null,
      history: [],
    },
  ],
  glossary: '',
  meetings: [],
};

export function adviseInput(over: Partial<AdviseInput> = {}): AdviseInput {
  return {
    meeting: meetingDoc(),
    analysis,
    transcript,
    project: projectCtx,
    model: 'gpt-advise',
    outputLanguage: 'ko',
    ...over,
  };
}

export function rawChange(over: Partial<AdviceChangeJson>): AdviceChangeJson {
  return {
    kind: 'keep_as_analysis',
    rationale: '근거',
    evidence: [],
    text: null,
    task: null,
    owner: null,
    owner_inferred: null,
    due: null,
    action_id: null,
    new_state: null,
    corrections: null,
    ...over,
  };
}
