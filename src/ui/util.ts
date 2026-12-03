import { App, Notice, TFile } from 'obsidian';
import { undoRecordedSerial, type UndoRecord } from '../app/undo';
import type { AppDeps } from '../app';
import { parseHms } from '../vault';
import type { UndoStore } from './logic/undoStore';
import { friendlyError, type ErrorAction, type FriendlyError } from './logic/errors';
import { meetingPathFor } from './logic/meetingPath';
import { VIEW_TYPE_R2P } from './view/constants';
import type { R2PSettings } from '../types';

export async function readClipboard(): Promise<string | null> {
  try {
    const t = await navigator.clipboard.readText();
    return t && t.trim() !== '' ? t : null;
  } catch {
    return null; // permission denied or unsupported: the caller shows an editable textarea
  }
}

export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export { acquireWakeLock, type WakeLockHandle } from '../platform/wakeLock';

/** Opens a note; never replaces the R2P view (a new tab is used when it is the active view or `newTab` is set). */
export async function openNote(app: App, path: string, opts: { newTab?: boolean } = {}): Promise<void> {
  const f = app.vault.getAbstractFileByPath(path);
  if (f instanceof TFile) {
    const inR2P = app.workspace.getMostRecentLeaf()?.view.getViewType() === VIEW_TYPE_R2P;
    await app.workspace.getLeaf(opts.newTab || inR2P ? 'tab' : false).openFile(f);
  }
  else new Notice(`노트를 찾을 수 없습니다: ${path}`);
}

/** Path of the meeting note for the active file (a meeting note itself, or its transcript note); null otherwise. */
export function activeMeetingPath(app: App, settings: R2PSettings): string | null {
  return meetingPathFor(app.workspace.getActiveFile()?.path ?? '', settings.rootFolder);
}

export function localDateTimeInputValue(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function parseAttendees(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,，、\n]/)) {
    const n = raw.trim();
    if (n !== '' && !out.includes(n)) out.push(n);
  }
  return out;
}

/** "mm:ss" or "hh:mm:ss" (or plain seconds) -> seconds; null when empty or invalid. */
export function parseTimeInput(text: string): number | null {
  const t = text.trim();
  if (t === '') return null;
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(\d{1,3}):(\d{2})$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return parseHms(t);
}

export function errorText(e: unknown): string {
  return friendlyError(e).message;
}

function isFriendly(e: unknown): e is FriendlyError {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return typeof o.message === 'string' && typeof o.next === 'string' && typeof o.action === 'string' && typeof o.detail === 'string' && !(e instanceof Error);
}

const ACTION_LABELS: Record<ErrorAction, string> = {
  'open-settings': '설정 열기',
  retry: '다시 시도',
  'pick-file': '다른 파일 고르기',
  none: '',
};

/** Error block: message, next step, optional action button, collapsed detail. */
export function renderError(el: HTMLElement, e: unknown | FriendlyError, handlers: Partial<Record<ErrorAction, () => void>> = {}): void {
  const f = isFriendly(e) ? e : friendlyError(e);
  const box = el.createDiv({ cls: 'r2p-errorbox' });
  box.createDiv({ cls: 'r2p-errorbox-msg', text: f.message });
  if (f.next) box.createDiv({ cls: 'r2p-errorbox-next', text: f.next });
  const handler = handlers[f.action];
  if (handler && f.action !== 'none') {
    const actions = box.createDiv({ cls: 'r2p-errorbox-actions' });
    const btn = actions.createEl('button', { text: ACTION_LABELS[f.action], cls: 'mod-cta' });
    btn.addEventListener('click', handler);
  }
  if (f.detail) {
    const d = box.createEl('details', { cls: 'r2p-details' });
    d.createEl('summary', { text: '자세히' });
    d.createEl('pre', { text: f.detail });
  }
}

export function noticeError(prefix: string, e: unknown): void {
  const f = friendlyError(e);
  new Notice(`${prefix}: ${f.message}${f.next ? ` ${f.next}` : ''}`, 8000);
}

export function noticeWithAction(text: string, button: string, onClick: () => void, timeoutMs = 8000): Notice {
  const frag = document.createDocumentFragment();
  frag.createSpan({ text });
  const btn = frag.createEl('button', { text: button, cls: 'r2p-notice-btn' });
  const notice = new Notice(frag, timeoutMs);
  btn.addEventListener('click', () => {
    onClick();
    notice.hide();
  });
  return notice;
}

export const UNDO_BUSY_NOTICE = '회의를 처리하는 중이라 지금은 되돌릴 수 없습니다. 끝난 뒤 다시 시도해 주세요.';

/**
 * Tells the user what was changed and, when the edit was recorded, offers to undo it for 10 s. The record is also kept
 * as `host.undo.last` until the next change.
 */
export function offerUndo(host: { buildDeps(): AppDeps; undo: UndoStore; runner: { writesVault(): boolean } }, rec: UndoRecord | null, text: string): void {
  if (!rec) {
    new Notice(text);
    return;
  }
  if (rec.tooLarge) {
    new Notice(`${text} (변경이 커서 되돌리기는 제공하지 않습니다)`);
    return;
  }
  if (rec.files.length === 0) {
    new Notice(text);
    return;
  }
  host.undo.set(rec);
  noticeWithAction(
    text,
    '되돌리기',
    () => {
      if (host.runner.writesVault()) {
        new Notice(UNDO_BUSY_NOTICE, 6000);
        return;
      }
      void undoRecordedSerial(host.buildDeps().vault, rec)
        .then((r) => {
          const bad = r.skipped.filter((s) => !s.reason.startsWith('휴지통'));
          new Notice(bad.length === 0 ? '되돌렸습니다.' : `일부만 되돌렸습니다: ${[...new Set(bad.map((s) => s.reason))].join(' · ')}`);
          if (host.undo.last === rec) host.undo.clear();
        })
        .catch((e) => new Notice(`되돌리지 못했습니다: ${e instanceof Error ? e.message : String(e)}`));
    },
    10000,
  );
}
