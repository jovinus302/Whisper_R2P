import { describe, expect, it } from 'vitest';
import type { Transcript } from '../../src/types';
import type { ClipboardInput, MeetingDoc, ProjectContext } from '../../src/vault';
import { InvalidInputError } from '../../src/vault';
import { buildClipboardText } from '../../src/share/clipboard';

const transcript: Transcript = {
  utterances: [
    { startSec: 5, speaker: '김하늘', text: '알파 일정부터 확인하겠습니다.' },
    { startSec: 70, speaker: '이바다', text: '베타 출시는 1월로 가야 합니다.' },
    { startSec: 130, speaker: '김하늘', text: '그럼 그렇게 확정하죠.' },
    { startSec: 4000, speaker: '박구름', text: '마지막으로 정리합니다.' },
  ],
  durationSec: 4100,
  model: 'test',
  source: 'gateway',
  gaps: [{ startSec: 200, endSec: 260, reason: '' }],
};

const canonicalMd = [
  '---',
  'foo: bar',
  '---',
  '<!-- r2p:begin canonical -->',
  '## 요약',
  '- [[김하늘|하늘]]이 일정을 [[알파]] 기준으로 정리 ![[첨부.png]]',
  '',
  '## 액션 아이템',
  '- [ ] 일정표 공유 — [[이바다]] 📅 2026-12-05 ^a-20261130-1400-1',
  '> [!note]+ 참고',
  '> 본문 %%숨김%% 끝',
  '<!-- r2p:end canonical -->',
].join('\n');

function meeting(over: Partial<MeetingDoc['frontmatter']> = {}, canonical = true): MeetingDoc {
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
      ...over,
    },
    canonical: canonical
      ? {
          origin: { kind: 'pipeline', model: 'gpt-test', at: '2026-11-30T15:00:00' },
          format: 'markdown',
          markdown: canonicalMd,
          summary: null,
        }
      : null,
    analyses: [],
    history: [],
    transcriptPath: null,
    warnings: [],
  };
}

const project: ProjectContext = {
  project: '알파',
  path: 'R2P/Projects/알파/알파.md',
  updated: '2026-11-30',
  lastMeeting: null,
  state: '알파는 [[베타]] 연동을 기다리는 중입니다.',
  stateSource: null,
  stateHistory: [],
  decisions: Array.from({ length: 25 }, (_, i) => ({
    date: '2026-11-01',
    text: `결정 번호 ${i + 1} [[링크|표시]]`,
    sourceNote: '2026-11-01 1000 킥오프',
    analysisId: null,
  })),
  actions: [
    {
      id: 'a-20261101-1000-1',
      task: '열린 일',
      owner: '김하늘',
      ownerInferred: false,
      due: '2026-12-01',
      done: false,
      doneDate: null,
      timestamps: [],
      sourceNote: '2026-11-01 1000 킥오프',
      resolvedIn: null,
      history: [],
    },
    {
      id: 'a-20261101-1000-2',
      task: '끝난 일',
      owner: null,
      ownerInferred: false,
      due: null,
      done: true,
      doneDate: '2026-11-20',
      timestamps: [],
      sourceNote: null,
      resolvedIn: null,
      history: [],
    },
  ],
  glossary: '',
  meetings: [],
};

function input(over: Partial<ClipboardInput> = {}): ClipboardInput {
  return { meeting: meeting(), transcript, project, ...over };
}

describe('buildClipboardText', () => {
  it('summary: header + stripped canonical', () => {
    const out = buildClipboardText({ kind: 'summary' }, input());
    expect(out.startsWith('# 회의: 주간회의\n- 일시: 2026-11-30 14:00 (74분)\n- 참석자: 김하늘, 이바다\n- 프로젝트: 알파\n')).toBe(true);
    expect(out).toContain('## 기준 정리본');
    expect(out).toContain('하늘이 일정을 알파 기준으로 정리 (첨부: 첨부.png)');
    expect(out).toContain('- [ ] 일정표 공유 — 이바다 (기한 2026-12-05)');
    expect(out).toContain('> **참고**');
    expect(out.endsWith('\n')).toBe(true);
    expect(out.endsWith('\n\n')).toBe(false);
  });

  it('strips frontmatter, wikilinks, block ids, managed-block comments, %% comments', () => {
    const out = buildClipboardText({ kind: 'summary' }, input());
    expect(out).not.toMatch(/\[\[|\]\]/);
    expect(out).not.toContain('r2p:');
    expect(out).not.toContain('<!--');
    expect(out).not.toContain('^a-20261130');
    expect(out).not.toContain('foo: bar');
    expect(out).not.toContain('%%');
    expect(out).not.toContain('숨김');
  });

  it('header degrades cleanly with missing parts', () => {
    const out = buildClipboardText(
      { kind: 'summary' },
      input({ meeting: meeting({ start: null, durationMin: null, attendees: [], project: 'Unsorted' }) }),
    );
    expect(out.split('\n').slice(0, 4)).toEqual([
      '# 회의: 주간회의',
      '- 일시: 2026-11-30',
      '- 참석자: 미상',
      '- 프로젝트: 미분류',
    ]);
  });

  it('summary without canonical says so', () => {
    const out = buildClipboardText({ kind: 'summary' }, input({ meeting: meeting({}, false) }));
    expect(out).toContain('(정리본 없음)');
  });

  it('transcript: full lines with gaps', () => {
    const out = buildClipboardText({ kind: 'transcript' }, input());
    expect(out).toContain('## 전사 전문');
    expect(out).toContain('[00:00:05] 김하늘: 알파 일정부터 확인하겠습니다.');
    expect(out).toContain('[00:01:10] 이바다: 베타 출시는 1월로 가야 합니다.');
    expect(out).toContain('[00:03:20–00:04:20] (전사 실패 구간)');
    expect(out).not.toContain('## 기준 정리본');
  });

  it('transcript-range: only utterances inside the range', () => {
    const out = buildClipboardText({ kind: 'transcript-range', fromSec: 60, toSec: 140 }, input());
    expect(out).toContain('## 전사 (00:01:00–00:02:20)');
    expect(out).toContain('이바다: 베타');
    expect(out).toContain('김하늘: 그럼 그렇게');
    expect(out).not.toContain('알파 일정부터');
    expect(out).not.toContain('마지막으로');
  });

  it('transcript-speakers: only the chosen speakers', () => {
    const out = buildClipboardText({ kind: 'transcript-speakers', speakers: ['김하늘', '박구름'] }, input());
    expect(out).toContain('## 전사 (화자: 김하늘, 박구름)');
    expect(out).toContain('김하늘: 알파 일정부터');
    expect(out).toContain('박구름: 마지막으로');
    expect(out).not.toContain('이바다: 베타');
  });

  it('summary+context: includes state, open actions and the last 20 decisions, stripped', () => {
    const out = buildClipboardText({ kind: 'summary+context' }, input());
    expect(out).toContain('## 프로젝트 맥락: 알파');
    expect(out).toContain('### 현재 상태\n알파는 베타 연동을 기다리는 중입니다.');
    expect(out).toContain('### 열린 액션 아이템');
    expect(out).toContain('열린 일');
    expect(out).not.toContain('끝난 일');
    expect(out).toContain('### 결정 로그 (최근 20개)');
    expect(out).toContain('결정 번호 25 표시');
    expect(out).toContain('결정 번호 6 ');
    expect(out).not.toContain('결정 번호 5 ');
    expect(out).not.toMatch(/\[\[/);
  });

  it('summary+context without a project degrades to a note', () => {
    const out = buildClipboardText({ kind: 'summary+context' }, input({ project: null }));
    expect(out).toContain('## 기준 정리본');
    expect(out).toContain('(프로젝트 맥락 없음: 미분류 회의)');
  });

  it('transcript kinds without a transcript throw InvalidInputError', () => {
    const noT = input({ transcript: null });
    expect(() => buildClipboardText({ kind: 'transcript' }, noT)).toThrow(InvalidInputError);
    expect(() => buildClipboardText({ kind: 'transcript-range', fromSec: 0, toSec: 10 }, noT)).toThrow(InvalidInputError);
    expect(() => buildClipboardText({ kind: 'transcript-speakers', speakers: ['a'] }, noT)).toThrow(InvalidInputError);
  });

  it('rejects an empty range and an empty speaker list', () => {
    expect(() => buildClipboardText({ kind: 'transcript-range', fromSec: 50, toSec: 50 }, input())).toThrow(InvalidInputError);
    expect(() => buildClipboardText({ kind: 'transcript-speakers', speakers: [] }, input())).toThrow(InvalidInputError);
  });
});
