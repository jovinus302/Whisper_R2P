import { describe, expect, it } from 'vitest';
import { contextPackText, markActionDoneInMeetingText, renameMeetingTitle, setActionDone, ACTION_NOT_FOUND } from '../../src/app/meetingEdits';
import { loadMeetingDetail, loadProjectOverview, mergeActionState, splitAnalyses } from '../../src/app/meetingReadModel';
import { applyContextUpdate, ensureProjectNote, readProjectContext } from '../../src/context';
import { parseMeetingNote, writeMeetingNotes } from '../../src/vault';
import type { AnalysisEntry } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeInput, makeSummary, MEETING_PATH, ROOT } from '../vault/fixtures';
import { CFG, NOW } from '../context/helpers';
import { makeDeps, routingLlm } from './helpers';

const PROJECT_PATH = `${ROOT}/Projects/알파/알파.md`;
const PACK_PATH = `${ROOT}/Projects/알파/알파 - context pack.md`;

async function seed(over = {}) {
  const vault = new FakeVault();
  const r = await writeMeetingNotes(vault, ROOT, makeInput(over));
  const doc = parseMeetingNote(r.meetingPath, (await vault.read(r.meetingPath)) as string);
  return { vault, path: r.meetingPath, doc, actions: doc.canonical?.summary?.actionItems ?? [] };
}

async function seedWithProject() {
  const s = await seed();
  await ensureProjectNote(s.vault, ROOT, '알파', NOW);
  await applyContextUpdate(
    s.vault,
    CFG,
    {
      project: '알파',
      source: { kind: 'meeting', meetingNote: s.doc.name, meetingDate: '2026-11-30' },
      date: '2026-11-30',
      newState: null,
      addDecisions: [],
      addActions: s.actions.map((a) => ({ ...a, sourceNote: s.doc.name })),
      resolveActions: [],
      updateActions: [],
      linkMeeting: { date: '2026-11-30', name: s.doc.name },
    },
    NOW,
  );
  return s;
}

const deps = (vault: FakeVault) => makeDeps(routingLlm().llm, {}, vault).deps;

describe('renameMeetingTitle', () => {
  it('patches the frontmatter title and the H1, drops title_auto, keeps the file name, writes no project note', async () => {
    const { vault, path } = await seed({ titleAuto: true });
    expect(vault.get(path)).toContain('title_auto: true');
    const before = [...vault.files.keys()].sort();
    const r = await renameMeetingTitle(deps(vault), path, '  새 제목: 검토 #2  ');
    expect(r.title).toBe('새 제목 검토 2');
    const text = vault.get(path);
    expect(text).toMatch(/^title: 새 제목 검토 2$/m);
    expect(text).not.toContain('title_auto');
    expect(text).toContain('# 새 제목 검토 2');
    expect([...vault.files.keys()].sort()).toEqual(before);
    expect(r.written.some((w) => w.includes('/Projects/'))).toBe(false);
    const transcript = [...vault.files.keys()].find((k) => k.includes('/Transcripts/')) as string;
    expect(vault.get(transcript)).toContain('# 새 제목 검토 2 (전사)');
  });

  it('leaves an H1 the user edited alone and rejects an empty title', async () => {
    const { vault, path } = await seed();
    vault.files.set(path, vault.get(path).replace(/^# .*$/m, '# 내가 고친 제목'));
    await renameMeetingTitle(deps(vault), path, '바뀐 제목');
    expect(vault.get(path)).toContain('# 내가 고친 제목');
    expect(vault.get(path)).toContain('title: 바뀐 제목');
    await expect(renameMeetingTitle(deps(vault), path, '  ')).rejects.toThrow('제목이 비어 있습니다.');
  });
});

describe('markActionDoneInMeetingText', () => {
  it('ticks one line, keeps the note parseable and everything else byte-identical', async () => {
    const { vault, path, actions } = await seed();
    const text = (await vault.read(path)) as string;
    const id = actions[0].id;
    const next = markActionDoneInMeetingText(text, path, id, '2026-12-01');
    expect(next).not.toBeNull();
    const lines = (next as string).split('\n').filter((l) => l.includes(`^${id}`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- \[x\] .* ✅ 2026-12-01 \^/);
    const parsed = parseMeetingNote(path, next as string);
    const items = parsed.canonical?.summary?.actionItems ?? [];
    expect(items).toHaveLength(actions.length);
    expect(items.find((a) => a.id === id)).toMatchObject({ done: true, doneDate: '2026-12-01' });
    expect(items.filter((a) => a.id !== id).every((a) => !a.done)).toBe(true);
    const diff = (next as string).split('\n').filter((l, i) => l !== text.split('\n')[i]);
    expect(diff).toHaveLength(1);
  });

  it('returns null for unknown and already done ids', async () => {
    const { vault, path, actions } = await seed();
    const text = (await vault.read(path)) as string;
    expect(markActionDoneInMeetingText(text, path, 'nope', '2026-12-01')).toBeNull();
    const once = markActionDoneInMeetingText(text, path, actions[0].id, '2026-12-01') as string;
    expect(markActionDoneInMeetingText(once, path, actions[0].id, '2026-12-02')).toBeNull();
  });
});

describe('setActionDone', () => {
  it('ticks the meeting note, resolves the project action and refreshes the pack', async () => {
    const { vault, path, actions } = await seedWithProject();
    const id = actions[0].id;
    const r = await setActionDone(deps(vault), { actionId: id, meetingPath: path, project: null });
    expect(r).toMatchObject({ meetingUpdated: true, projectUpdated: true, warnings: [] });
    expect(r.written).toContain(path);
    expect(r.written).toContain(PROJECT_PATH);
    expect(r.written).toContain(PACK_PATH);
    expect(vault.get(path)).toMatch(new RegExp(`- \\[x\\] .* ✅ \\d{4}-\\d{2}-\\d{2} \\^${id}`));
    const ctx = await readProjectContext(vault, ROOT, '알파');
    const item = ctx?.actions.find((a) => a.id === id);
    expect(item).toMatchObject({ done: true });
    expect(ctx?.actions.find((a) => a.id === actions[1].id)?.done).toBe(false);
    const detail = await loadMeetingDetail(deps(vault), path);
    expect(detail.actions.find((a) => a.item.id === id)).toMatchObject({ done: true, inProject: true });
  });

  it('second call changes nothing and says so', async () => {
    const { vault, path, actions } = await seedWithProject();
    const d = deps(vault);
    await setActionDone(d, { actionId: actions[0].id, meetingPath: path, project: null });
    const writes = vault.writes.length;
    const r = await setActionDone(d, { actionId: actions[0].id, meetingPath: path, project: null });
    expect(r).toMatchObject({ meetingUpdated: false, projectUpdated: false, warnings: [ACTION_NOT_FOUND] });
    expect(vault.writes.length).toBe(writes);
  });

  it('Unsorted meeting: only the meeting note is updated', async () => {
    const { vault, path, actions } = await seed({ project: 'Unsorted' });
    const r = await setActionDone(deps(vault), { actionId: actions[0].id, meetingPath: path, project: null });
    expect(r).toMatchObject({ meetingUpdated: true, projectUpdated: false, warnings: [] });
  });

  it('unknown id writes nothing', async () => {
    const { vault, path } = await seedWithProject();
    const writes = vault.writes.length;
    const r = await setActionDone(deps(vault), { actionId: 'nope', meetingPath: path, project: null });
    expect(r).toMatchObject({ meetingUpdated: false, projectUpdated: false, warnings: [ACTION_NOT_FOUND] });
    expect(vault.writes.length).toBe(writes);
  });
});

describe('loadMeetingDetail / mergeActionState / splitAnalyses', () => {
  it('returns doc, transcript, speakers and merged actions', async () => {
    const { vault, path } = await seedWithProject();
    const detail = await loadMeetingDetail(deps(vault), path);
    expect(path).toBe(MEETING_PATH);
    expect(detail.canonicalState).toBe('structured');
    expect(detail.transcript?.utterances.length).toBeGreaterThan(0);
    expect(detail.speakers.map((s) => s.label)).toEqual(['김하늘', '이바다']);
    expect(detail.actions).toHaveLength(2);
    expect(detail.actions.every((a) => a.inProject && !a.done)).toBe(true);
    expect(detail.project?.project).toBe('알파');
  });

  it('marks an action done when the project lists it as resolved', async () => {
    const { vault, path, actions } = await seedWithProject();
    const ctx = await readProjectContext(vault, ROOT, '알파');
    const withDone = { ...ctx!, actions: ctx!.actions.map((a) => (a.id === actions[0].id ? { ...a, done: true, doneDate: '2026-12-01', resolvedIn: 'x' } : a)) };
    const merged = mergeActionState(actions, withDone);
    expect(merged[0]).toMatchObject({ done: true, doneDate: '2026-12-01', resolvedIn: 'x', inProject: true });
    expect(merged[1].done).toBe(false);
    expect(mergeActionState(actions, null).every((a) => !a.inProject)).toBe(true);
    void path;
  });

  it('splits asked (oldest first) from pasted (newest first)', () => {
    const e = (id: string, date: string, kind: 'asked' | 'pasted'): AnalysisEntry => ({
      id,
      date,
      question: null,
      model: null,
      text: id,
      origin: kind === 'asked' ? { kind: 'asked', model: 'm', scope: 'summary' } : { kind: 'pasted', source: 'other', label: null },
    });
    const r = splitAnalyses([e('q2', '2026-11-30T10:05:00', 'asked'), e('p1', '2026-11-30T09:00:00', 'pasted'), e('q1', '2026-11-30T10:00:00', 'asked'), e('p2', '2026-11-30T11:00:00', 'pasted')]);
    expect(r.qa.map((x) => x.id)).toEqual(['q1', 'q2']);
    expect(r.saved.map((x) => x.id)).toEqual(['p2', 'p1']);
  });

  it('a summary without structured actions yields none', async () => {
    const { vault, path } = await seed({ summary: makeSummary({ actionItems: [] }) });
    const detail = await loadMeetingDetail(deps(vault), path);
    expect(detail.actions).toEqual([]);
  });
});

describe('contextPackText', () => {
  it('returns the pack file text and its length', async () => {
    const s = await seedWithProject();
    const r = await contextPackText(deps(s.vault), '알파');
    expect(r.path).toBe(PACK_PATH);
    expect(r.text).toBe(await s.vault.read(PACK_PATH));
    expect(r.chars).toBe(r.text.length);
    expect(r.chars).toBeGreaterThan(0);
  });

  it('throws for Unsorted and for a missing project', async () => {
    const s = await seedWithProject();
    await expect(contextPackText(deps(s.vault), 'Unsorted')).rejects.toThrow();
    await expect(contextPackText(deps(s.vault), '없는프로젝트')).rejects.toThrow();
  });
});

describe('loadProjectOverview', () => {
  it('orders decisions newest first and splits open from done', async () => {
    const s = await seedWithProject();
    const id = s.actions[0].id;
    for (const [date, text, resolve] of [
      ['2026-12-01', '첫 번째 결정', [{ id, evidence: '완료' }]],
      ['2026-12-02', '두 번째 결정', []],
    ] as const) {
      await applyContextUpdate(
        s.vault,
        CFG,
        {
          project: '알파',
          source: { kind: 'meeting', meetingNote: s.doc.name, meetingDate: date },
          date,
          newState: null,
          addDecisions: [{ text, analysisId: null }],
          addActions: [],
          resolveActions: [...resolve],
          updateActions: [],
          linkMeeting: null,
        },
        NOW,
      );
    }
    const o = await loadProjectOverview(deps(s.vault), '알파');
    expect(o).not.toBeNull();
    expect(o!.decisions.map((d) => d.text)).toEqual(['두 번째 결정', '첫 번째 결정']);
    expect(o!.done.map((a) => a.id)).toEqual([id]);
    expect(o!.open).toHaveLength(s.actions.length - 1);
    expect(o!.packPath).toBe(PACK_PATH);
    expect(o!.packExists).toBe(false);
  });

  it('is null when the project note is missing', async () => {
    const s = await seed();
    expect(await loadProjectOverview(deps(s.vault), '없는프로젝트')).toBeNull();
  });
});
