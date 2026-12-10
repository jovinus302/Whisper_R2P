import { describe, expect, it } from 'vitest';
import { SyncGuard, gitSyncGate, resolveGitSyncCommand } from '../../src/ui/logic/gitSync';

describe('resolveGitSyncCommand', () => {
  it('prefers obsidian-git:push when its name matches', () => {
    expect(
      resolveGitSyncCommand({
        'obsidian-git:push': { id: 'obsidian-git:push', name: 'Git: Commit-and-sync' },
        'obsidian-git:other': { id: 'obsidian-git:other', name: 'Git: Create backup' },
      }),
    ).toBe('obsidian-git:push');
  });
  it('finds a different id by name', () => {
    expect(
      resolveGitSyncCommand({
        'obsidian-git:push': { name: 'Git: Push' },
        'obsidian-git:sync2': { name: 'Git: Commit-and-sync' },
        'other:x': { name: 'Commit-and-sync' },
      }),
    ).toBe('obsidian-git:sync2');
  });
  it('is hidden without the plugin', () => {
    expect(resolveGitSyncCommand({ 'other:x': { name: 'Git: Commit-and-sync' } })).toBeNull();
    expect(resolveGitSyncCommand(undefined)).toBeNull();
    expect(resolveGitSyncCommand({})).toBeNull();
  });
});

describe('gate and guard', () => {
  it('asks for confirmation only while a run is busy', () => {
    expect(gitSyncGate({ runBusy: true })).toBe('confirm');
    expect(gitSyncGate({ runBusy: false })).toBe('run');
  });
  it('blocks a double tap until the cooldown passes', () => {
    const g = new SyncGuard(3000);
    expect(g.tryStart(1000)).toBe(true);
    expect(g.tryStart(1200)).toBe(false);
    expect(g.active(2000)).toBe(true);
    expect(g.tryStart(4001)).toBe(true);
  });
});
