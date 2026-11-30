import { describe, expect, it } from 'vitest';

import { TFile, TFolder } from 'obsidian';
import { obsidianVaultAdapter } from '../../src/platform/vault';

function node<T extends object>(Cls: new () => T, path: string): T {
  const n = new Cls();
  (n as { path: string }).path = path;
  return n;
}

describe('obsidianVaultAdapter.list', () => {
  it('returns both files and subfolders (project listing depends on folders)', async () => {
    const folder = node(TFolder, 'R2P/Projects');
    folder.children = [node(TFolder, 'R2P/Projects/Alpha'), node(TFile, 'R2P/Projects/Beta.md')];
    const app = { vault: { getAbstractFileByPath: (p: string) => (p === 'R2P/Projects' ? folder : null) } };
    const v = obsidianVaultAdapter(app as never);
    expect((await v.list('R2P/Projects')).sort()).toEqual(['R2P/Projects/Alpha', 'R2P/Projects/Beta.md']);
    expect(await v.list('R2P/Missing')).toEqual([]);
  });
});
