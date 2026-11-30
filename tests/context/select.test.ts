import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { PROFILE_TEMPLATE_MD, renderCanonicalBlockContent, replaceBlock } from '../../src/vault';
import { fitContextToBudget, profileBody, selectContext } from '../../src/context/select';
import { applyContextUpdate, ensureProjectNote } from '../../src/context/projectStore';
import { renderContextForPrompt } from '../../src/llm/promptContext';
import { makeCfg, makeSelected } from '../llm/fixtures';
import { action, CFG, NOW, ROOT, seedMeeting } from './helpers';
import type { ActionItem } from '../../src/vault';

const PROFILE = `${ROOT}/00 Context/Profile.md`;

async function seedProject(v: FakeVault): Promise<void> {
  await ensureProjectNote(v, ROOT, '알파', NOW);
}

async function link(v: FakeVault, meetingNote: string, date: string): Promise<void> {
  await applyContextUpdate(v, CFG, {
    project: '알파',
    source: { kind: 'meeting', meetingNote, meetingDate: date },
    date,
    newState: null,
    addDecisions: [],
    addActions: [],
    resolveActions: [],
    updateActions: [],
    linkMeeting: { date, name: meetingNote },
  }, NOW);
}

describe('profileBody', () => {
  it('template-only counts as empty; real content is kept; missing is empty', () => {
    expect(profileBody(null)).toBe('');
    expect(profileBody(PROFILE_TEMPLATE_MD)).toBe('');
    const filled = PROFILE_TEMPLATE_MD.replace(/## 역할\n/, '## 역할\n나는 알파 팀의 기획자입니다.\n');
    expect(profileBody(filled)).toContain('나는 알파 팀의 기획자입니다.');
  });
});

describe('selectContext', () => {
  it('gathers state, open actions, glossary, people, projects and recent canonicals (newest first)', async () => {
    const v = new FakeVault({
      [`${ROOT}/People/김하늘.md`]: '---\ntype: person\n---\n# 김하늘\n',
      [`${ROOT}/People/이바다.md`]: '---\ntype: person\n---\n# 이바다\n',
      [PROFILE]: '---\ntype: profile\nname: 최보람\n---\n# 프로필\n## 역할\n알파 기획\n',
    });
    await seedProject(v);
    const m1 = await seedMeeting(v, { meta: { date: '2026-11-23', startTime: '10:00', title: '킥오프', fingerprint: 'a' } });
    const m2 = await seedMeeting(v, {});
    await link(v, m1.meetingNote, '2026-11-23');
    await link(v, m2.meetingNote, '2026-11-30');
    await applyContextUpdate(v, CFG, {
      project: '알파',
      source: { kind: 'meeting', meetingNote: m2.meetingNote, meetingDate: '2026-11-30' },
      date: '2026-11-30',
      newState: '알파는 시안 검토 중',
      addDecisions: [],
      addActions: [action('a-1', '하나'), action('a-2', '둘', { done: true })],
      resolveActions: [{ id: 'a-2', evidence: 'x' }],
      updateActions: [],
      linkMeeting: null,
    }, NOW);

    const ctx = await selectContext(v, CFG, '알파');
    expect(ctx.project).toBe('알파');
    expect(ctx.isUnsorted).toBe(false);
    expect(ctx.profile).toContain('알파 기획');
    expect(ctx.state).toBe('알파는 시안 검토 중');
    expect(ctx.openActions.map((a) => a.id)).toEqual(['a-1']);
    expect(ctx.people).toEqual(['김하늘', '이바다']);
    expect(ctx.projects).toEqual(['알파']);
    expect(ctx.recentMeetings.map((m) => m.name)).toEqual([m2.meetingNote, m1.meetingNote]);
    expect(ctx.recentMeetings[0].text).toContain('## 요약');
    expect(ctx.recentMeetings[0].text).toContain('## 결정사항');
    expect(ctx.recentMeetings[0].text).not.toContain('## 액션 아이템');
    expect(ctx.trimmed).toEqual([]);
    expect(ctx.chars).toBe(renderContextForPrompt(ctx).length);
  });

  it('limits to recentMeetings, skipping missing notes and placeholder canonicals', async () => {
    const v = new FakeVault();
    await seedProject(v);
    const names: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const m = await seedMeeting(v, { meta: { date: `2026-11-0${i}`, startTime: '10:00', title: `회의${i}`, fingerprint: `f${i}` } });
      names.push(m.meetingNote);
      await link(v, m.meetingNote, `2026-11-0${i}`);
    }
    await link(v, '2026-11-09 0900 사라진 회의', '2026-11-09');
    const ph = await seedMeeting(v, { summary: null, meta: { date: '2026-11-08', startTime: '10:00', title: '실패', fingerprint: 'fx' } });
    await link(v, ph.meetingNote, '2026-11-08');
    const ctx = await selectContext(v, makeCfgRoot({ recentMeetings: 2 }), '알파');
    expect(ctx.recentMeetings.map((m) => m.name)).toEqual([names[3], names[2]]);
  });

  it('uses a capped prefix for markdown canonicals', async () => {
    const v = new FakeVault();
    await seedProject(v);
    const m = await seedMeeting(v, {});
    await link(v, m.meetingNote, '2026-11-30');
    const path = `${ROOT}/Meetings/2026/11/${m.meetingNote}.md`;
    const content = renderCanonicalBlockContent({
      format: 'markdown',
      origin: { kind: 'promoted', analysisId: 'an-1', from: { kind: 'pasted', source: 'other', label: null }, model: null, at: '2026-11-30T15:00:00' },
      markdown: '가'.repeat(5000),
      summary: null,
    });
    const replaced = replaceBlock(v.get(path), 'canonical', content, { kind: 'error' });
    v.files.set(path, replaced);
    const ctx = await selectContext(v, CFG, '알파');
    expect(ctx.recentMeetings).toHaveLength(1);
    expect(ctx.recentMeetings[0].text.length).toBeLessThanOrEqual(3000);
    expect(ctx.recentMeetings[0].text.startsWith('가')).toBe(true);
  });

  it('Unsorted gets profile, people and projects but no project parts', async () => {
    const v = new FakeVault({
      [PROFILE]: '---\ntype: profile\n---\n## 역할\n알파 기획\n',
      [`${ROOT}/People/김하늘.md`]: '# 김하늘',
    });
    await seedProject(v);
    const ctx = await selectContext(v, CFG, 'Unsorted');
    expect(ctx.isUnsorted).toBe(true);
    expect(ctx.state).toBe('');
    expect(ctx.openActions).toEqual([]);
    expect(ctx.recentMeetings).toEqual([]);
    expect(ctx.profile).toContain('알파 기획');
    expect(ctx.people).toEqual(['김하늘']);
    expect(ctx.projects).toEqual(['알파']);
  });

  it('a project without a note yields an empty project context', async () => {
    const ctx = await selectContext(new FakeVault(), CFG, '신규');
    expect(ctx.state).toBe('');
    expect(ctx.recentMeetings).toEqual([]);
  });

  it('never writes', async () => {
    const v = new FakeVault();
    await seedProject(v);
    const n = v.writes.length;
    await selectContext(v, CFG, '알파');
    expect(v.writes.length).toBe(n);
  });
});

function makeCfgRoot(over: Parameters<typeof makeCfg>[0]) {
  return makeCfg({ rootFolder: ROOT, ...over });
}

describe('fitContextToBudget (trimming order)', () => {
  const open = (n: number): ActionItem[] =>
    Array.from({ length: n }, (_, i) =>
      action(`a-${i + 1}`, `할 일 ${i + 1}`, { sourceNote: `2026-11-${String(10 + (i % 15)).padStart(2, '0')} 1000 회의` }),
    );
  const big = () =>
    makeSelected({
      profile: 'P'.repeat(3000),
      state: 'S'.repeat(2000),
      glossary: 'G'.repeat(3000),
      openActions: open(30),
      recentMeetings: [
        { name: '최신', date: '2026-11-23', text: 'A'.repeat(1500) },
        { name: '중간', date: '2026-11-16', text: 'B'.repeat(1500) },
        { name: '오래됨', date: '2026-11-09', text: 'C'.repeat(1500) },
      ],
    });
  const size = (c: ReturnType<typeof big>) => renderContextForPrompt(c).length;

  it('is a no-op when it fits', () => {
    const c = big();
    const r = fitContextToBudget(c, 1_000_000);
    expect(r.trimmed).toEqual([]);
    expect(r.chars).toBe(size(c));
    expect(r.recentMeetings).toHaveLength(3);
  });

  it('step 1 drops the oldest meeting first, one at a time', () => {
    const c = big();
    const full = size(c);
    const r = fitContextToBudget(c, full - 100);
    expect(r.recentMeetings.map((m) => m.name)).toEqual(['최신', '중간']);
    expect(r.profile).toBe(c.profile);
    const r2 = fitContextToBudget(c, full - 2500);
    expect(r2.recentMeetings.map((m) => m.name)).toEqual(['최신']);
    expect(r2.trimmed).toHaveLength(2);
  });

  it('step 2 truncates the profile to 1500 once meetings are gone', () => {
    const c = { ...big(), recentMeetings: [] };
    const r = fitContextToBudget(c, size(c) - 500);
    expect(r.profile.length).toBeLessThan(1600);
    expect(r.profile.startsWith('P'.repeat(1500))).toBe(true);
    expect(r.glossary).toBe(c.glossary);
    expect(r.chars).toBeLessThanOrEqual(size(c) - 500);
  });

  it('step 3 truncates the glossary, step 4 keeps 15 most recent open actions', () => {
    const base = { ...big(), recentMeetings: [], profile: 'P'.repeat(1500) };
    const afterProfile = fitContextToBudget(base, size(base) - 1);
    expect(afterProfile.profile).toBe(base.profile);
    expect(afterProfile.glossary.length).toBeLessThan(1600);
    const g = { ...base, glossary: 'G'.repeat(1500) };
    const r = fitContextToBudget(g, size(g) - 1);
    expect(r.openActions).toHaveLength(15);
    expect(r.trimmed.some((t) => t.includes('열린 액션'))).toBe(true);
    // newest source dates survive, original order is kept
    const ids = r.openActions.map((a) => Number(a.id.slice(2)));
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    const dates = r.openActions.map((a) => a.sourceNote!.slice(0, 10));
    expect(Math.min(...dates.map((d) => Number(d.slice(8))))).toBeGreaterThanOrEqual(11);
  });

  it('steps 5-6 drop profile and glossary, then truncate the state; transcript is not involved', () => {
    const base = { ...big(), recentMeetings: [], openActions: [] };
    const tiny = fitContextToBudget(base, 400);
    expect(tiny.profile).toBe('');
    expect(tiny.glossary).toBe('');
    expect(tiny.state.length).toBeLessThan(base.state.length);
    expect(tiny.chars).toBeLessThanOrEqual(400);
    expect(tiny.trimmed.length).toBeGreaterThanOrEqual(3);
    expect(fitContextToBudget(base, 0).state).toBe('');
  });

  it('does not mutate its input', () => {
    const c = big();
    const copy = JSON.stringify(c);
    fitContextToBudget(c, 500);
    expect(JSON.stringify(c)).toBe(copy);
  });
});
