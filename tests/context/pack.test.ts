import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { InvalidInputError, NoteNotFoundError } from '../../src/vault';
import type { DecisionLogEntry, ProjectContext } from '../../src/vault';
import { renderContextPack, writeContextPack, type PackInput } from '../../src/context/pack';
import { applyContextUpdate, ensureProjectNote } from '../../src/context/projectStore';
import { action, CFG, NOW, ROOT, seedMeeting } from './helpers';

const PACK = `${ROOT}/Projects/알파/알파 - context pack.md`;
const cfg = { contextPackMaxChars: 30000, packDecisions: 20, packMeetings: 3 };

function decisions(n: number): DecisionLogEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    date: '2026-11-30',
    text: `결정 번호 ${String(i + 1).padStart(2, '0')}`,
    sourceNote: '2026-11-30 1400 주간회의',
    analysisId: null,
  }));
}

function context(over: Partial<ProjectContext> = {}): ProjectContext {
  return {
    project: '알파',
    path: 'p.md',
    updated: '2026-11-30',
    lastMeeting: null,
    state: '알파는 [[시안]] 검토 중입니다.',
    stateSource: null,
    stateHistory: [],
    decisions: decisions(25),
    actions: [
      action('a-20261123-1000-1', '예산표 정리', { owner: '박구름', due: '2026-12-01', sourceNote: '2026-11-23 1000 킥오프' }),
      action('a-20261123-1000-2', '끝난 일', { done: true, doneDate: '2026-11-24' }),
    ],
    glossary: '',
    meetings: [],
    ...over,
  };
}

function input(over: Partial<PackInput> = {}): PackInput {
  return {
    project: '알파',
    userName: '최보람',
    profile: '프로필 내용',
    context: context(),
    recentCanonicals: [
      { name: '2026-11-30 1400 주간회의', date: '2026-11-30', markdown: '## 요약\n- 최신 회의 [[링크]]' },
      { name: '2026-11-23 1000 킥오프', date: '2026-11-23', markdown: '## 요약\n- 중간 회의' },
      { name: '2026-11-16 1000 기획', date: '2026-11-16', markdown: '## 요약\n- 오래된 회의' },
    ],
    generatedAt: '2026-11-30T15:00:00',
    ...over,
  };
}

describe('renderContextPack', () => {
  it('renders the documented layout, stripped of Obsidian syntax', () => {
    const out = renderContextPack(input(), cfg);
    expect(out.startsWith('# 알파 — 컨텍스트 팩\n생성: 2026-11-30 15:00 · R2P 플러그인이 자동 생성한 파일입니다. 직접 수정하지 마세요.\n\n## 지시\n')).toBe(true);
    expect(out).toContain('You are helping 최보람 with project 알파. Answer in Korean (한국어).');
    expect(out).toContain('the decision log wins');
    const order = ['## 지시', '## 사용자 프로필', '## 현재 상태', '## 결정 로그 (최근 20개)', '## 열린 액션 아이템', '## 최근 회의 정리본', '### 2026-11-30 1400 주간회의']
      .map((h) => out.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).not.toContain('[[');
    expect(out).not.toMatch(/\^a-\d/);
    expect(out).not.toContain('📅');
    expect(out).not.toContain('r2p:');
    expect(out).toContain('알파는 시안 검토 중입니다.');
    expect(out).toContain('예산표 정리');
    expect(out).toContain('(기한 2026-12-01)');
    expect(out).not.toContain('끝난 일');
    expect(out).toContain('- 최신 회의 링크');
    expect(out.endsWith('\n')).toBe(true);
    expect(out.endsWith('\n\n')).toBe(false);
  });

  it('includes only the most recent packDecisions and packMeetings', () => {
    const out = renderContextPack(input(), { ...cfg, packDecisions: 5, packMeetings: 2 });
    expect(out).toContain('(최근 5개)');
    expect(out).toContain('결정 번호 25');
    expect(out).toContain('결정 번호 21');
    expect(out).not.toContain('결정 번호 20');
    expect(out).toContain('### 2026-11-23 1000 킥오프');
    expect(out).not.toContain('2026-11-16 1000 기획');
  });

  it('uses the output language instruction', () => {
    expect(renderContextPack(input({ outputLanguage: 'en' }), cfg)).toContain('Answer in English.');
  });

  it('shows (없음) for empty sections', () => {
    const out = renderContextPack(input({ profile: '', context: context({ state: '', decisions: [], actions: [] }), recentCanonicals: [] }), cfg);
    expect(out.split('(없음)').length - 1).toBe(5);
  });

  it('size cap: drops the oldest meeting summaries first, then reduces decisions, then profile, then truncates', () => {
    const long = (c: string) => `## 요약\n${(c + ' 긴 내용입니다. ').repeat(120)}`;
    const wide = decisions(30).map((d) => ({ ...d, text: d.text + ' ' + '결'.repeat(100) }));
    const big = input({
      profile: '프'.repeat(3000),
      context: context({ state: '상'.repeat(2000), decisions: wide }),
      recentCanonicals: [
        { name: '2026-11-30 1400 최신', date: '2026-11-30', markdown: long('최신') },
        { name: '2026-11-23 1000 중간', date: '2026-11-23', markdown: long('중간') },
        { name: '2026-11-16 1000 오래됨', date: '2026-11-16', markdown: long('오래됨') },
      ],
    });
    const huge = 1_000_000;
    const len = (o: Partial<typeof cfg>) => renderContextPack(big, { ...cfg, contextPackMaxChars: huge, ...o }).length;
    const full = len({});
    const noMeetings = len({ packMeetings: 0 });
    const dec10 = len({ packMeetings: 0, packDecisions: 10 });
    const dec5 = len({ packMeetings: 0, packDecisions: 5 });
    expect(full).toBeGreaterThan(noMeetings);
    expect(noMeetings).toBeGreaterThan(dec10);
    expect(dec10).toBeGreaterThan(dec5);

    // 1. oldest meeting goes first; everything else is intact
    const a1 = renderContextPack(big, { ...cfg, contextPackMaxChars: full - 100 });
    expect(a1).not.toContain('2026-11-16 1000 오래됨');
    expect(a1).toContain('2026-11-23 1000 중간');
    expect(a1).toContain('(최근 20개)');
    expect(a1.length).toBeLessThanOrEqual(full - 100);

    // 1b. all meetings gone, decisions untouched
    const a2 = renderContextPack(big, { ...cfg, contextPackMaxChars: noMeetings });
    expect(a2).not.toContain('### ');
    expect(a2).toContain('(최근 20개)');
    expect(a2.length).toBeLessThanOrEqual(noMeetings);

    // 2. decisions 20 -> 10 -> 5, profile still whole
    const a3 = renderContextPack(big, { ...cfg, contextPackMaxChars: noMeetings - 1 });
    expect(a3).toContain('(최근 10개)');
    expect(a3).toContain('프'.repeat(3000));
    expect(a3.length).toBeLessThanOrEqual(noMeetings - 1);
    const a4 = renderContextPack(big, { ...cfg, contextPackMaxChars: dec10 - 1 });
    expect(a4).toContain('(최근 5개)');
    expect(a4).toContain('프'.repeat(3000));

    // 3. profile cut to 1000
    const a5 = renderContextPack(big, { ...cfg, contextPackMaxChars: dec5 - 1 });
    expect(a5).toContain('(최근 5개)');
    expect(a5).not.toContain('프'.repeat(3000));
    expect(a5).toContain('프'.repeat(1000));
    expect(a5).not.toContain('프'.repeat(1001));
    expect(a5.length).toBeLessThanOrEqual(dec5 - 1);

    // 4. proportional truncation; header and instructions are never cut
    const tight = renderContextPack(big, { ...cfg, contextPackMaxChars: 1500 });
    expect(tight.length).toBeLessThanOrEqual(1500);
    expect(tight.startsWith('# 알파 — 컨텍스트 팩')).toBe(true);
    expect(tight).toContain('the decision log wins');
    expect(tight).toContain('## 최근 회의 정리본');
  });
});

describe('writeContextPack', () => {
  it('writes only the pack from profile name, project note and recent canonicals', async () => {
    const v = new FakeVault({
      [`${ROOT}/00 Context/Profile.md`]: '---\ntype: profile\nname: 최보람\n---\n## 역할\n알파 기획\n',
    });
    await ensureProjectNote(v, ROOT, '알파', NOW);
    const m = await seedMeeting(v, {});
    await applyContextUpdate(v, CFG, {
      project: '알파',
      source: { kind: 'meeting', meetingNote: m.meetingNote, meetingDate: '2026-11-30' },
      date: '2026-11-30',
      newState: '알파는 시안 검토 중',
      addDecisions: [{ text: '베타 출시는 1월로 한다', analysisId: null }],
      addActions: [action('a-1', '초안 정리')],
      resolveActions: [],
      updateActions: [],
      linkMeeting: { date: '2026-11-30', name: m.meetingNote },
    }, NOW);
    const before = new Map(v.files);
    const r = await writeContextPack(v, CFG, '알파', NOW);
    expect(r.path).toBe(PACK);
    expect(r.written).toEqual([PACK]);
    const text = v.get(PACK);
    expect(r.chars).toBe(text.length);
    expect(text).toContain('You are helping 최보람 with project 알파');
    expect(text).toContain('알파 기획');
    expect(text).toContain('알파는 시안 검토 중');
    expect(text).toContain('베타 출시는 1월로 한다');
    expect(text).toContain('초안 정리');
    expect(text).toContain(`### ${m.meetingNote}`);
    expect(text).not.toContain('[[');
    for (const [k, val] of before) expect(v.get(k)).toBe(val);
    // regenerating with the same clock changes nothing and writes nothing
    const again = await writeContextPack(v, CFG, '알파', NOW);
    expect(again.written).toEqual([]);
  });

  it('falls back to 사용자, and refuses Unsorted / missing notes', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    await writeContextPack(v, CFG, '알파', NOW);
    expect(v.get(PACK)).toContain('You are helping 사용자 with project 알파');
    await expect(writeContextPack(v, CFG, 'Unsorted', NOW)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(writeContextPack(v, CFG, '없는프로젝트', NOW)).rejects.toBeInstanceOf(NoteNotFoundError);
  });
});
