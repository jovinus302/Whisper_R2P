import type { App } from 'obsidian';
import type { R2PSettings } from '../types';

export const TRANSCRIBE_SECRET_ID = 'r2p-transcribe-key';
export const LLM_SECRET_ID = 'r2p-llm-key';

/** Structural view of Obsidian's SecretStorage (absent on older Obsidian versions). */
export interface SecretStoreLike {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** Feature-detects `app.secretStorage` at runtime. Returns null when unavailable. */
export function getSecretStore(app: App): SecretStoreLike | null {
  const s = (app as unknown as { secretStorage?: Partial<SecretStoreLike> }).secretStorage;
  if (s && typeof s.getSecret === 'function' && typeof s.setSecret === 'function') {
    return s as SecretStoreLike;
  }
  return null;
}

/**
 * Fills apiKey fields from secret storage when available (otherwise keeps the values
 * loaded from data.json). Mutates and returns the given settings.
 */
export function loadApiKeys(store: SecretStoreLike | null, settings: R2PSettings): R2PSettings {
  if (!store) return settings;
  try {
    const t = store.getSecret(TRANSCRIBE_SECRET_ID);
    const l = store.getSecret(LLM_SECRET_ID);
    if (t) settings.transcribe.apiKey = t;
    if (l) settings.llm.apiKey = l;
  } catch {
    /* secret storage failure: fall back to data.json values */
  }
  return settings;
}

/**
 * Persists keys to secret storage when available and returns the settings object that
 * should be written to data.json (keys blanked if they live in secret storage).
 */
export function storeApiKeys(store: SecretStoreLike | null, settings: R2PSettings): R2PSettings {
  if (!store) return settings;
  try {
    store.setSecret(TRANSCRIBE_SECRET_ID, settings.transcribe.apiKey);
    store.setSecret(LLM_SECRET_ID, settings.llm.apiKey);
  } catch {
    return settings; // could not store securely: keep in data.json so the key is not lost
  }
  return {
    ...settings,
    transcribe: { ...settings.transcribe, apiKey: '' },
    llm: { ...settings.llm, apiKey: '' },
  };
}
