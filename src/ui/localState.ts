import type { App } from 'obsidian';

export const LOCAL_KEYS = {
  roundTrip: 'r2p-roundtrip',
  drafts: 'r2p-drafts',
  models: 'r2p-models',
  jobNotified: 'r2p-job-notified',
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
