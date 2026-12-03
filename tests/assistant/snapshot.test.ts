import { describe, expect, it } from 'vitest';
import { buildSnapshot, currentFingerprint, LIMITS, meetingFingerprint } from '../../src/assistant/snapshot';
import { normalizeRoot, vaultPaths } from '../../src/vault';
import { patchFrontmatter } from '../../src/vault/yaml';
import { seed } from './helpers';

describe('buildSnapshot', () => {
  it('numbers summary, decisions and actions, done ones included', async () => {
    const s = await seed();
    const snap = await buildSnapshot(s.deps, { meetingPath: s.meetingPath });
    const m = snap.meeting!;
    expect(snap.scope).toBe('meeting');
    expect(m.format).toBe('structured');
    expect(m.summary.map((x) => x.ref)).toEqual(['S1', 'S2', 'S3']);
    expect(m.decisions.map((x) => x.ref)).toEqual(['D1', 'D2']);
    expect(m.actions.map((x) => x.ref)).toEqual(['A1', 'A2']);
    expect(m.actions[0].task).toBe('초안 정리');
    expect(m.topics).toEqual(['출시 일정']);
    expect(m.project).toBe('알파');
    expect(m.speakers.map((x) => x.label)).toEqual(['화자 1', '화자 2']);
    const text = (await s.vault.read(s.meetingPath)) as string;
    const done = text.replace(/- \[ \] (.*초안 정리)/, '- [x] $1');
    expect(done).not.toBe(text);
    s.vault.files.set(s.meetingPath, done);
    const again = (await buildSnapshot(s.deps, { meetingPath: s.meetingPath })).meeting!;
    expect(again.actions).toHaveLength(2);
    expect(again.actions[0].done).toBe(true);
  });

  it('caps glossary entries and speaker samples', async () => {
    const s = await seed();
    const lines = Array.from({ length: 160 }, (_, i) => `- 용어${i}`).join('\n');
    const path = vaultPaths(normalizeRoot(s.deps.settings.rootFolder)).glossary;
    s.vault.files.set(path, `---\ntype: glossary\n---\n# 용어집\n\n## 용어\n\n${lines}\n`);
    const snap = await buildSnapshot(s.deps, { meetingPath: s.meetingPath });
    expect(snap.glossary.length).toBe(LIMITS.glossaryEntries);
    for (const sp of snap.meeting!.speakers) expect(sp.sample.length).toBeLessThanOrEqual(LIMITS.speakerSample);
  });

  it('global scope has no meeting', async () => {
    const s = await seed();
    const snap = await buildSnapshot(s.deps, null);
    expect(snap.scope).toBe('global');
    expect(snap.meeting).toBeNull();
    expect(snap.projects).toContain('알파');
  });

  it('refuses a meeting that is mid-move', async () => {
    const s = await seed();
    const text = (await s.vault.read(s.meetingPath)) as string;
    s.vault.files.set(s.meetingPath, patchFrontmatter(text, [['moving_from', '[[베타]]']], []));
    await expect(buildSnapshot(s.deps, { meetingPath: s.meetingPath })).rejects.toThrow('프로젝트 이동');
  });
});

describe('fingerprint', () => {
  it('changes with canonical, title or project; not with text outside the blocks', async () => {
    const s = await seed();
    const f0 = await currentFingerprint(s.deps, s.meetingPath);
    expect((await buildSnapshot(s.deps, { meetingPath: s.meetingPath })).meeting!.fingerprint).toBe(f0);
    const text = (await s.vault.read(s.meetingPath)) as string;

    s.vault.files.set(s.meetingPath, text + '\n\n내가 쓴 메모\n');
    expect(await currentFingerprint(s.deps, s.meetingPath)).toBe(f0);

    s.vault.files.set(s.meetingPath, patchFrontmatter(text, [['title', '다른 제목']], []));
    expect(await currentFingerprint(s.deps, s.meetingPath)).not.toBe(f0);

    s.vault.files.set(s.meetingPath, patchFrontmatter(text, [['project', '[[베타]]']], []));
    expect(await currentFingerprint(s.deps, s.meetingPath)).not.toBe(f0);

    s.vault.files.set(s.meetingPath, text.replace('베타 출시를 1월로 정했다.', '베타 출시를 2월로 정했다.'));
    expect(await currentFingerprint(s.deps, s.meetingPath)).not.toBe(f0);
  });

  it('depends on the speaker set', () => {
    expect(meetingFingerprint('a', 't', null, ['화자 1'])).not.toBe(meetingFingerprint('a', 't', null, ['화자 1', '화자 2']));
    expect(meetingFingerprint('a', 't', null, ['b', 'a'])).toBe(meetingFingerprint('a', 't', null, ['a', 'b']));
  });
});
