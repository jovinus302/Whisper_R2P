import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { parseFrontmatter } from '../../src/vault';
import { readProjectRegistry, rebuildProjectRegistry, registerProject, writeIndex } from '../../src/context/indexNote';
import { applyContextUpdate, ensureProjectNote } from '../../src/context/projectStore';
import { action, CFG, NOW, ROOT, seedMeeting } from './helpers';

const INDEX = `${ROOT}/00 Context/Index.md`;

describe('registerProject / readProjectRegistry', () => {
  it('registers sorted and unique, idempotent, creates the file when absent', async () => {
    const v = new FakeVault();
    expect(await readProjectRegistry(v, ROOT)).toEqual([]);
    expect(await registerProject(v, ROOT, '베타', NOW)).toEqual([INDEX]);
    expect(await registerProject(v, ROOT, '알파', NOW)).toEqual([INDEX]);
    expect(await registerProject(v, ROOT, '알파', NOW)).toEqual([]);
    expect(await readProjectRegistry(v, ROOT)).toEqual(['베타', '알파']);
    expect(v.writes).toHaveLength(2);
    const text = v.get(INDEX);
    expect(text).toContain('type: r2p-index');
    expect(text).toContain('projects: [베타, 알파]');
    expect(text).toContain('# R2P 인덱스');
  });

  it('never registers Unsorted and keeps user text outside the frontmatter list', async () => {
    const v = new FakeVault({ [INDEX]: '---\ntype: r2p-index\nprojects: [알파]\nmemo: 내 키\n---\n# 내 제목\n본문\n' });
    expect(await registerProject(v, ROOT, 'Unsorted', NOW)).toEqual([]);
    await registerProject(v, ROOT, '베타', NOW);
    const text = v.get(INDEX);
    expect(text).toContain('memo: 내 키');
    expect(text).toContain('# 내 제목\n본문\n');
    expect(parseFrontmatter(text).data['projects']).toEqual(['베타', '알파'].sort());
  });
});

describe('writeIndex', () => {
  it('renders projects (state first line, open actions) and recent meetings', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    await ensureProjectNote(v, ROOT, '베타', NOW);
    await applyContextUpdate(v, CFG, {
      project: '알파',
      source: { kind: 'meeting', meetingNote: 'N', meetingDate: '2026-11-30' },
      date: '2026-11-30',
      newState: '\n알파는 시안 검토 중\n두 번째 줄',
      addDecisions: [],
      addActions: [action('a-1', '일 하나'), action('a-2', '일 둘')],
      resolveActions: [],
      updateActions: [],
      linkMeeting: null,
    }, NOW);
    await seedMeeting(v, { project: '알파' });
    await seedMeeting(v, { project: 'Unsorted', meta: { title: '잡담', startTime: '16:00', fingerprint: 'fp-2' } });

    const r = await writeIndex(v, CFG, NOW);
    expect(r.path).toBe(INDEX);
    expect(r.written).toEqual([INDEX]);
    const text = v.get(INDEX);
    expect(text).toContain('- [[알파]] — 알파는 시안 검토 중 · 열린 액션 2');
    expect(text).toContain('- [[베타]] — (상태 없음) · 열린 액션 0');
    expect(text).toContain('- [[2026-11-30 1600 잡담]] · 미분류');
    expect(text).toContain('- [[2026-11-30 1400 주간회의]] · 알파');
    expect(text.indexOf('1600 잡담')).toBeLessThan(text.indexOf('1400 주간회의'));
    expect(parseFrontmatter(text).data['projects']).toEqual(['베타', '알파'].sort());
  });

  it('strips list, quote, heading and checkbox markers from the state excerpt', async () => {
    const cases: Array<[string, string]> = [
      ['- 팀은 시안을 검토 중', '팀은 시안을 검토 중'],
      ['* 팀은 시안을 검토 중', '팀은 시안을 검토 중'],
      ['1. 팀은 시안을 검토 중', '팀은 시안을 검토 중'],
      ['> - [ ] 팀은 시안을 검토 중', '팀은 시안을 검토 중'],
      ['## 팀은 시안을 검토 중', '팀은 시안을 검토 중'],
      ['-\n- [x] 팀은 시안을 검토 중', '팀은 시안을 검토 중'],
    ];
    for (const [state, expected] of cases) {
      const v = new FakeVault();
      await ensureProjectNote(v, ROOT, '알파', NOW);
      await applyContextUpdate(v, CFG, {
        project: '알파',
        source: { kind: 'meeting', meetingNote: 'N', meetingDate: '2026-11-30' },
        date: '2026-11-30',
        newState: state,
        addDecisions: [],
        addActions: [],
        resolveActions: [],
        updateActions: [],
        linkMeeting: null,
      }, NOW);
      await writeIndex(v, CFG, NOW);
      expect(v.get(INDEX)).toContain(`- [[알파]] — ${expected} · 열린 액션 0`);
    }
  });

  it('marks a registered project without a note, and is idempotent', async () => {
    const v = new FakeVault();
    await registerProject(v, ROOT, '감마', NOW);
    await writeIndex(v, CFG, NOW);
    expect(v.get(INDEX)).toContain('- [[감마]] — (노트 없음)');
    const before = v.get(INDEX);
    const nWrites = v.writes.length;
    const r = await writeIndex(v, CFG, new Date(2026, 11, 5, 9, 0, 0));
    expect(r.written).toEqual([]);
    expect(v.get(INDEX)).toBe(before);
    expect(v.writes.length).toBe(nWrites);
  });

  it('preserves user text outside the index block', async () => {
    const v = new FakeVault({
      [INDEX]: '---\ntype: r2p-index\nprojects: []\n---\n# 내 인덱스\n\n앞 메모\n\n<!-- r2p:begin index -->\n옛 내용\n<!-- r2p:end index -->\n\n뒤 메모 ✍️\n',
    });
    await writeIndex(v, CFG, NOW);
    const text = v.get(INDEX);
    expect(text).toContain('# 내 인덱스\n\n앞 메모\n\n<!-- r2p:begin index -->');
    expect(text).toContain('<!-- r2p:end index -->\n\n뒤 메모 ✍️\n');
    expect(text).not.toContain('옛 내용');
  });
});

describe('rebuildProjectRegistry', () => {
  it('recovers the registry from meeting frontmatter after Index.md was deleted', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    await seedMeeting(v, { project: '알파' });
    await seedMeeting(v, { project: '베타', meta: { title: '베타 점검', startTime: '16:00', fingerprint: 'fp-2' } });
    await seedMeeting(v, { project: 'Unsorted', meta: { title: '잡담', startTime: '17:00', fingerprint: 'fp-3' } });
    v.files.delete(INDEX);
    const r = await rebuildProjectRegistry(v, CFG, NOW);
    expect(r.projects).toEqual(['베타', '알파']);
    expect(await readProjectRegistry(v, ROOT)).toEqual(['베타', '알파']);
    expect(r.written).toContain(INDEX);
    expect(v.get(INDEX)).toContain('- [[알파]]');
  });
});
