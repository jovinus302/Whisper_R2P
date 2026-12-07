import { describe, expect, it } from 'vitest';
import { AI_GUIDE_MD, AI_GUIDE_MD_V1, GITIGNORE_LINES, PROFILE_HINT_LINES, PROFILE_TEMPLATE_MD, mergeGitignore, scaffoldVault, upgradeAiGuides } from '../../src/vault/scaffold';
import { parseFrontmatter } from '../../src/vault/yaml';
import { FakeVault } from './fakeVault';
import { NOW } from './fixtures';

describe('scaffoldVault', () => {
  it('creates folders and files once; a second run writes nothing', async () => {
    const vault = new FakeVault();
    const first = await scaffoldVault(vault, 'R2P', NOW);
    expect(first.written).toEqual(['R2P/CLAUDE.md', 'R2P/AGENTS.md', 'R2P/00 Context/Profile.md', '.gitignore']);
    expect(first.skipped).toEqual([]);
    for (const f of ['R2P', 'R2P/00 Context', 'R2P/Meetings', 'R2P/Transcripts', 'R2P/Projects', 'R2P/People', 'R2P/Inbox', 'R2P/Intelligence']) {
      expect(vault.folders.has(f), f).toBe(true);
    }
    expect(vault.files.has('R2P/00 Context/Index.md')).toBe(false);
    expect(vault.get('R2P/CLAUDE.md')).toBe(AI_GUIDE_MD);
    expect(vault.get('R2P/AGENTS.md')).toBe(AI_GUIDE_MD);
    expect(vault.get('R2P/00 Context/Profile.md')).toBe(PROFILE_TEMPLATE_MD);

    vault.writes.length = 0;
    const second = await scaffoldVault(vault, 'R2P', NOW);
    expect(second.written).toEqual([]);
    expect(second.skipped).toEqual(['R2P/CLAUDE.md', 'R2P/AGENTS.md', 'R2P/00 Context/Profile.md', '.gitignore']);
    expect(vault.writes).toEqual([]);
  });

  it('never overwrites user-edited files', async () => {
    const vault = new FakeVault({
      'R2P/CLAUDE.md': '내가 고친 안내문\n',
      'R2P/00 Context/Profile.md': '---\ntype: profile\nname: 홍길동\n---\n## 역할\n제품 담당\n',
    });
    const r = await scaffoldVault(vault, 'R2P', NOW);
    expect(vault.get('R2P/CLAUDE.md')).toBe('내가 고친 안내문\n');
    expect(vault.get('R2P/00 Context/Profile.md')).toBe('---\ntype: profile\nname: 홍길동\n---\n## 역할\n제품 담당\n');
    expect(r.skipped).toEqual(['R2P/CLAUDE.md', 'R2P/00 Context/Profile.md']);
    expect(r.written).toEqual(['R2P/AGENTS.md', '.gitignore']);
  });

  it('merges into an existing .gitignore without touching its lines', async () => {
    const existing = 'node_modules/\n*.log\n*.m4a\n';
    const vault = new FakeVault({ '.gitignore': existing });
    await scaffoldVault(vault, 'R2P', NOW);
    const text = vault.get('.gitignore');
    expect(text.startsWith(existing)).toBe(true);
    expect(text.slice(existing.length).split('\n')[0]).toBe('# R2P');
    const lines = text.split('\n');
    for (const l of GITIGNORE_LINES) expect(lines.filter((x) => x === l)).toHaveLength(1);
  });

  it('works with an empty root (files at the vault root)', async () => {
    const vault = new FakeVault();
    const r = await scaffoldVault(vault, '', NOW);
    expect(r.written).toEqual(['CLAUDE.md', 'AGENTS.md', '00 Context/Profile.md', '.gitignore']);
    expect(vault.folders.has('')).toBe(false);
    expect(vault.folders.has('People')).toBe(true);
  });
});

describe('mergeGitignore', () => {
  it('creates a new file for null or blank input', () => {
    const out = mergeGitignore(null);
    expect(out).toBe(`# R2P\n${GITIGNORE_LINES.join('\n')}\n`);
    expect(mergeGitignore('')).toBe(out);
    expect(mergeGitignore('  \n')).toBe(out);
  });
  it('appends only missing lines, never reorders or removes, and is idempotent', () => {
    const existing = '.trash/\n# 내 설정\n*.tmp\n*.mp3';
    const out = mergeGitignore(existing);
    expect(out).not.toBeNull();
    const text = out as string;
    expect(text.startsWith(existing + '\n')).toBe(true);
    const appended = text.slice(existing.length + 1).split('\n');
    expect(appended[0]).toBe('# R2P');
    expect(appended).not.toContain('.trash/');
    expect(appended).not.toContain('*.mp3');
    expect(appended).toContain('*.wav');
    expect(mergeGitignore(text)).toBeNull();
  });
  it('returns null when everything is present, and does not repeat the comment', () => {
    expect(mergeGitignore(GITIGNORE_LINES.join('\n'))).toBeNull();
    const partial = '# R2P\n.trash/\n';
    const out = mergeGitignore(partial) as string;
    expect(out.split('\n').filter((l) => l === '# R2P')).toHaveLength(1);
  });
  it('keeps CRLF endings of an existing file', () => {
    const out = mergeGitignore('a\r\nb\r\n') as string;
    expect(out.startsWith('a\r\nb\r\n# R2P\r\n')).toBe(true);
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
  });
});

describe('templates', () => {
  it('Profile template has the documented frontmatter and sections', () => {
    const fm = parseFrontmatter(PROFILE_TEMPLATE_MD);
    expect(fm.data.type).toBe('profile');
    expect(fm.data.name).toBeNull();
    for (const h of ['## 역할', '## 팀', '## 자주 쓰는 용어', '## 선호하는 출력 스타일']) expect(PROFILE_TEMPLATE_MD).toContain(h);
    for (const hint of PROFILE_HINT_LINES) expect(PROFILE_TEMPLATE_MD).toContain(hint);
  });
  it('AI guide covers the required instructions', () => {
    for (const s of ['00 Context/Index.md', 'Projects/', 'r2p:', 'Transcripts/', 'canonical', '추가 분석', 'Inbox/', 'project:']) {
      expect(AI_GUIDE_MD).toContain(s);
    }
    expect(AI_GUIDE_MD).not.toMatch(/\r/);
  });
});

describe('upgradeAiGuides', () => {
  it('replaces an untouched earlier guide (any line endings), leaves edited, current and missing files alone', async () => {
    const vault = new FakeVault({
      'R2P/CLAUDE.md': AI_GUIDE_MD_V1.replace(/\n/g, '\r\n'),
      'R2P/AGENTS.md': AI_GUIDE_MD_V1 + '\n내가 덧붙인 줄\n',
    });
    expect(await upgradeAiGuides(vault, 'R2P')).toEqual(['R2P/CLAUDE.md']);
    expect(vault.get('R2P/CLAUDE.md')).toBe(AI_GUIDE_MD);
    expect(vault.get('R2P/AGENTS.md')).toBe(AI_GUIDE_MD_V1 + '\n내가 덧붙인 줄\n');
    expect(await upgradeAiGuides(vault, 'R2P')).toEqual([]);
    expect(await upgradeAiGuides(new FakeVault(), 'R2P')).toEqual([]);
  });

  it('the current guide explains the Intelligence folder; the old one did not', () => {
    for (const s of ['Intelligence/Review Signals/', '리뷰 평가 기준.md', '리뷰 레이더 - 내 프로젝트.md', '(리뷰어)', '리뷰 레이더', 'Pre-Reviews/']) expect(AI_GUIDE_MD).toContain(s);
    expect(AI_GUIDE_MD_V1).not.toContain('Intelligence/');
    expect(AI_GUIDE_MD.startsWith(AI_GUIDE_MD_V1.split('## 메모나')[0])).toBe(true);
  });
});
