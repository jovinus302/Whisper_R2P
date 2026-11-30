import { Platform, type App } from 'obsidian';

export const LOCAL_KEYS = {
  roundTrip: 'r2p-roundtrip',
  drafts: 'r2p-drafts',
  models: 'r2p-models',
  jobNotified: 'r2p-job-notified',
  view: 'r2p-view',
} as const;

function fallbackKey(app: App, key: string): string {
  return `r2p:${app.vault.getName()}:${key}`;
}

/** Per-device, per-vault state (never synced). Never throws. */
export function loadLocal<T>(app: App, key: string, fallback: T): T {
  try {
    if (typeof app.loadLocalStorage === 'function') {
      const v = app.loadLocalStorage(key) as unknown;
      return v === null || v === undefined ? fallback : (v as T);
    }
    const raw = window.localStorage.getItem(fallbackKey(app, key));
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function saveLocal(app: App, key: string, value: unknown): void {
  try {
    if (typeof app.saveLocalStorage === 'function') {
      app.saveLocalStorage(key, value);
      return;
    }
    window.localStorage.setItem(fallbackKey(app, key), JSON.stringify(value));
  } catch {
    // best effort
  }
}

export interface ViewPrefs {
  /** Open the R2P meetings view when Obsidian starts on this device. */
  openOnStart: boolean;
}

/** Per-device view preferences; the default is on for mobile only. */
export function loadViewPrefs(app: App): ViewPrefs {
  const v = loadLocal<Partial<ViewPrefs> | null>(app, LOCAL_KEYS.view, null);
  return { openOnStart: typeof v?.openOnStart === 'boolean' ? v.openOnStart : Platform.isMobile };
}

export function saveViewPrefs(app: App, p: ViewPrefs): void {
  saveLocal(app, LOCAL_KEYS.view, p);
}
