import { App, Notice, TFile } from 'obsidian';
import { meetingNotePath, normalizeRoot, parseHms } from '../vault';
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

export interface WakeLockHandle {
  release(): Promise<void>;
}

interface WakeLockSentinelLike {
  release(): Promise<void>;
}

/** Keeps the screen on while a long job runs (feature-detected; returns null when unsupported or denied). */
export async function acquireWakeLock(): Promise<WakeLockHandle | null> {
  const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } };
  if (!nav.wakeLock) return null;
  let sentinel: WakeLockSentinelLike | null = null;
  let active = true;
  const request = async (): Promise<void> => {
    try {
      sentinel = await nav.wakeLock!.request('screen');
    } catch {
      sentinel = null;
    }
  };
  // The browser drops the lock when the page is hidden; take it again when visible.
  const onVisible = (): void => {
    if (active && document.visibilityState === 'visible') void request();
  };
  document.addEventListener('visibilitychange', onVisible);
  await request();
  return {
    async release() {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      try {
        await sentinel?.release();
      } catch {
        /* already released */
      }
    },
  };
}

export async function openNote(app: App, path: string): Promise<void> {
  const f = app.vault.getAbstractFileByPath(path);
  if (f instanceof TFile) await app.workspace.getLeaf(false).openFile(f);
  else new Notice(`노트를 찾을 수 없습니다: ${path}`);
}

/** Path of the meeting note for the active file (a meeting note itself, or its transcript note); null otherwise. */
export function activeMeetingPath(app: App, settings: R2PSettings): string | null {
  const f = app.workspace.getActiveFile();
  if (!f || f.extension !== 'md') return null;
  const root = normalizeRoot(settings.rootFolder);
  const prefix = root === '' ? '' : `${root}/`;
  if (f.path.startsWith(`${prefix}Meetings/`)) return f.path;
  if (f.path.startsWith(`${prefix}Transcripts/`) && f.basename.endsWith(' (transcript)')) {
    try {
      return meetingNotePath(root, f.basename.slice(0, -' (transcript)'.length));
    } catch {
      return null;
    }
  }
  return null;
}

export function requireMeeting(app: App, settings: R2PSettings): string | null {
  const p = activeMeetingPath(app, settings);
  if (!p) new Notice('R2P 회의 노트(또는 전사 노트)를 연 상태에서 실행해 주세요.');
  return p;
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
  return e instanceof Error ? e.message : String(e);
}

export function missingKey(settings: R2PSettings, which: 'transcribe' | 'llm'): boolean {
  const cfg = which === 'transcribe' ? settings.transcribe : settings.llm;
  if (cfg.apiKey.trim() === '' || cfg.baseUrl.trim() === '') {
    new Notice(`설정에서 ${which === 'transcribe' ? '전사' : 'LLM'} 엔드포인트와 API 키를 입력해 주세요.`);
    return true;
  }
  return false;
}
