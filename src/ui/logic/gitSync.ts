/** "Git: Commit-and-sync" of the community plugin Obsidian Git, offered as a button. Pure logic (no Obsidian import). */

export interface CommandLike {
  id?: string;
  name?: string;
}

const PREFERRED_ID = 'obsidian-git:push';
const NAME_RE = /commit-and-sync|backup/i;

/** Id of the Obsidian Git commit-and-sync command, or null when the plugin (or the command) is missing. */
export function resolveGitSyncCommand(commands: Record<string, CommandLike> | null | undefined): string | null {
  if (!commands) return null;
  const preferred = commands[PREFERRED_ID];
  if (preferred && typeof preferred.name === 'string' && NAME_RE.test(preferred.name)) return PREFERRED_ID;
  for (const [id, c] of Object.entries(commands)) {
    if (id.startsWith('obsidian-git:') && c && typeof c.name === 'string' && NAME_RE.test(c.name)) return id;
  }
  return null;
}

/** 'confirm' while a processing run is active (a commit could capture a half-written note), else 'run'. */
export function gitSyncGate(o: { runBusy: boolean }): 'run' | 'confirm' {
  return o.runBusy ? 'confirm' : 'run';
}

export const GIT_SYNC_CONFIRM = {
  title: '동기화',
  body: '처리 중인 녹음이 있습니다. 그래도 동기화할까요?',
  ok: '동기화',
  cancel: '취소',
};

export const GIT_SYNC_COOLDOWN_MS = 3000;

/** Blocks a second start until the cooldown has passed (double tap). */
export class SyncGuard {
  private until = 0;

  constructor(private readonly cooldownMs = GIT_SYNC_COOLDOWN_MS) {}

  tryStart(now: number): boolean {
    if (now < this.until) return false;
    this.until = now + this.cooldownMs;
    return true;
  }

  active(now: number): boolean {
    return now < this.until;
  }

  remainingMs(now: number): number {
    return Math.max(0, this.until - now);
  }
}
