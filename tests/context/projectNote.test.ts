import { describe, expect, it } from 'vitest';
import {
  extractGlossary,
  parseDecisionLine,
  parseMeetingLinkLine,
  parseProjectNote,
  PROJECT_HEADINGS,
  renderDecisionLine,
  renderMeetingLinkLine,
  renderNewProjectNote,
} from '../../src/context/projectNote';

const NOW = new Date(2026, 10, 30, 14, 0, 0);

const EXPECTED_NEW = `---
type: project-context
project: 알파
updated: 2026-11-30
last_meeting: null
---
# 알파

## 현재 상태

<!-- r2p:begin state -->
<!-- r2p:end state -->

## 열린 액션 아이템

<!-- r2p:begin actions -->
<!-- r2p:end actions -->

## 결정 로그

<!-- r2p:begin decisions -->
<!-- r2p:end decisions -->

## 회의 목록

<!-- r2p:begin meetings -->
<!-- r2p:end meetings -->

## 이전 상태

<!-- r2p:begin state-history -->
<!-- r2p:end state-history -->

## 용어집

- 용어: 설명

## 메모

`;

describe('renderNewProjectNote / parseProjectNote', () => {
  it('renders the documented layout exactly', () => {
    expect(renderNewProjectNote('알파', NOW)).toBe(EXPECTED_NEW);
  });

  it('parses a new note as empty context (template glossary counts as empty)', () => {
    const ctx = parseProjectNote('알파', 'R2P/Projects/알파/알파.md', EXPECTED_NEW);
    expect(ctx).toEqual({
      project: '알파',
      path: 'R2P/Projects/알파/알파.md',
      updated: '2026-11-30',
      lastMeeting: null,
      state: '',
      stateSource: null,
      stateHistory: [],
      decisions: [],
      actions: [],
      glossary: '',
      meetings: [],
    });
  });

  it('parses a filled note', () => {
    const text = `---
type: project-context
project: 알파
updated: 2026-12-02
last_meeting: "[[2026-11-30 1400 주간회의]]"
---
# 알파

## 현재 상태

<!-- r2p:begin state -->
<!-- r2p:meta {"v":1,"source":"2026-11-30 1400 주간회의","at":"2026-11-30T15:00:00"} -->
알파는 시안 검토 중입니다.
두 번째 줄
<!-- r2p:end state -->

## 열린 액션 아이템

<!-- r2p:begin actions -->
- [ ] 예산표 정리 — [[박구름]] (출처 [[2026-11-23 1000 킥오프]]) 📅 2026-12-01 ^a-20261123-1000-1
- [x] 시안 공유 — [[김하늘]] (출처 [[2026-11-23 1000 킥오프]], 해결 [[2026-11-30 1400 주간회의]]) ✅ 2026-11-30 ^a-20261123-1000-2
    - 2026-11-30 완료 처리: 공유했다 ([[2026-11-30 1400 주간회의]])
<!-- r2p:end actions -->

## 결정 로그

<!-- r2p:begin decisions -->
- 2026-11-23 시안은 2안으로 간다 ([[2026-11-23 1000 킥오프]])
- 2026-12-02 출시는 1월 (추정 아님) ([[2026-11-30 1400 주간회의]], 추가 분석 an-20261202-1)
<!-- r2p:end decisions -->

## 회의 목록

<!-- r2p:begin meetings -->
- 2026-11-30 [[2026-11-30 1400 주간회의]]
- 2026-11-23 [[2026-11-23 1000 킥오프]]
<!-- r2p:end meetings -->

## 이전 상태

<!-- r2p:begin state-history -->
<!-- r2p:end state-history -->

## 용어집

- 시안: 디자인 초안

## 메모

내 메모
`;
    const ctx = parseProjectNote('알파', 'p.md', text);
    expect(ctx.updated).toBe('2026-12-02');
    expect(ctx.lastMeeting).toBe('2026-11-30 1400 주간회의');
    expect(ctx.state).toBe('알파는 시안 검토 중입니다.\n두 번째 줄');
    expect(ctx.stateSource).toBe('2026-11-30 1400 주간회의');
    expect(ctx.actions.map((a) => [a.id, a.done, a.owner, a.due, a.doneDate])).toEqual([
      ['a-20261123-1000-1', false, '박구름', '2026-12-01', null],
      ['a-20261123-1000-2', true, '김하늘', null, '2026-11-30'],
    ]);
    expect(ctx.actions[1].history).toEqual(['2026-11-30 완료 처리: 공유했다 ([[2026-11-30 1400 주간회의]])']);
    expect(ctx.actions[1].resolvedIn).toBe('2026-11-30 1400 주간회의');
    expect(ctx.decisions).toEqual([
      { date: '2026-11-23', text: '시안은 2안으로 간다', sourceNote: '2026-11-23 1000 킥오프', analysisId: null },
      { date: '2026-12-02', text: '출시는 1월 (추정 아님)', sourceNote: '2026-11-30 1400 주간회의', analysisId: 'an-20261202-1' },
    ]);
    expect(ctx.meetings).toEqual([
      { date: '2026-11-30', name: '2026-11-30 1400 주간회의' },
      { date: '2026-11-23', name: '2026-11-23 1000 킥오프' },
    ]);
    expect(ctx.glossary).toBe('- 시안: 디자인 초안');
  });
});

describe('line grammars', () => {
  it('decision lines round trip, with and without analysis provenance', () => {
    const a = { date: '2026-11-30', text: '출시는 1월로 한다', sourceNote: '2026-11-30 1400 주간회의', analysisId: null };
    const b = { ...a, date: '2026-12-02', analysisId: 'an-20261202-1' };
    expect(renderDecisionLine(a)).toBe('- 2026-11-30 출시는 1월로 한다 ([[2026-11-30 1400 주간회의]])');
    expect(renderDecisionLine(b)).toBe('- 2026-12-02 출시는 1월로 한다 ([[2026-11-30 1400 주간회의]], 추가 분석 an-20261202-1)');
    expect(parseDecisionLine(renderDecisionLine(a))).toEqual(a);
    expect(parseDecisionLine(renderDecisionLine(b))).toEqual(b);
  });

  it('decision text is made single-line, tolerates " (" and marker-like text', () => {
    const e = { date: '2026-11-30', text: '일정 (1차)\n확정 <!-- r2p:end decisions -->', sourceNote: 'N', analysisId: null };
    const line = renderDecisionLine(e);
    expect(line.includes('\n')).toBe(false);
    expect(line).not.toMatch(/<!--\s*r2p:/);
    expect(parseDecisionLine(line)).toEqual({ ...e, text: '일정 (1차) 확정 <!-- r2p:end decisions -->' });
  });

  it('rejects unparseable decision / meeting lines', () => {
    expect(parseDecisionLine('- 메모만 있음')).toBeNull();
    expect(parseMeetingLinkLine('아무 줄')).toBeNull();
  });

  it('meeting link lines round trip', () => {
    const m = { date: '2026-11-30', name: '2026-11-30 1400 주간회의' };
    expect(renderMeetingLinkLine(m)).toBe('- 2026-11-30 [[2026-11-30 1400 주간회의]]');
    expect(parseMeetingLinkLine(renderMeetingLinkLine(m))).toEqual(m);
  });
});

describe('extractGlossary', () => {
  it('returns raw section text up to the next heading, template-only is empty', () => {
    expect(extractGlossary('## 용어집\n\n- 용어: 설명\n\n## 메모\n')).toBe('');
    expect(extractGlossary('## 용어집\n\n- A: a\n- B: b\n\n## 메모\nx')).toBe('- A: a\n- B: b');
    expect(extractGlossary('# 제목\n내용')).toBe('');
    // the placeholder row is never a term, even when real terms were added below it
    expect(extractGlossary('## 용어집\n\n- 용어: 설명\n- 시안: 디자인 초안\n\n## 메모\n')).toBe('- 시안: 디자인 초안');
    expect(PROJECT_HEADINGS.glossary).toBe('용어집');
  });
});
