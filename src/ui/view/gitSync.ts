import { Platform, setIcon, setTooltip } from 'obsidian';
import { confirmModal } from '../ConfirmModal';
import { GIT_SYNC_CONFIRM, SyncGuard, gitSyncGate, resolveGitSyncCommand, type CommandLike } from '../logic/gitSync';
import type { ViewHost } from './types';

interface CommandsApi {
  commands?: Record<string, CommandLike>;
  executeCommandById?: (id: string) => boolean;
}

const guard = new SyncGuard();

function api(host: ViewHost): CommandsApi | undefined {
  return (host.app as unknown as { commands?: CommandsApi }).commands;
}

/** Id of the Obsidian Git commit-and-sync command if it is installed and enabled. */
export function gitSyncId(host: ViewHost): string | null {
  return resolveGitSyncCommand(api(host)?.commands);
}

/** Runs the command (after a confirmation while a run is active); false when it did not start. */
export async function runGitSync(host: ViewHost): Promise<boolean> {
  const id = gitSyncId(host);
  const a = api(host);
  if (!id || !a?.executeCommandById) return false;
  if (guard.active(Date.now())) return false;
  if (gitSyncGate({ runBusy: host.runner.isBusy() }) === 'confirm') {
    if (!(await confirmModal(host.app, GIT_SYNC_CONFIRM))) return false;
  }
  if (!guard.tryStart(Date.now())) return false;
  a.executeCommandById(id);
  return true;
}

/** Adds the sync button when Obsidian Git offers the command; returns null otherwise. */
export function addGitSyncButton(parent: HTMLElement, host: ViewHost, o: { cls?: string } = {}): HTMLButtonElement | null {
  if (!gitSyncId(host)) return null;
  const label = 'Git: Commit-and-sync';
  const b = parent.createEl('button', {
    cls: ['r2p-syncbtn', ...(o.cls ? [o.cls] : [])],
    attr: { 'aria-label': label, type: 'button' },
  });
  setIcon(b.createSpan({ cls: 'r2p-btn-icon' }), 'cloud-upload');
  const text = b.createSpan({ cls: 'r2p-syncbtn-text', text: '동기화' });
  if (!Platform.isMobile) setTooltip(b, label);
  b.addEventListener('click', () => {
    if (b.disabled) return;
    void runGitSync(host).then((started) => {
      if (!started) return;
      b.disabled = true;
      text.setText('동기화 중…');
      window.setTimeout(() => {
        b.disabled = false;
        text.setText('동기화');
      }, guard.remainingMs(Date.now()));
    });
  });
  return b;
}
