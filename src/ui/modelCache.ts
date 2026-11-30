import type { App } from 'obsidian';
import type { EndpointConfig } from '../types';
import { LOCAL_KEYS, loadLocal, saveLocal } from './localState';

export interface ModelCacheEntry {
  baseUrl: string;
  models: string[];
  at: number;
}

const norm = (u: string): string => u.trim().replace(/\/+$/, '').replace(/\/v1$/, '').toLowerCase();

type Store = Record<string, ModelCacheEntry>;

/** Models last fetched from this base URL (per device; the API key is never stored). */
export function getCachedModels(app: App, baseUrl: string): ModelCacheEntry | null {
  const all = loadLocal<Store>(app, LOCAL_KEYS.models, {});
  const e = all?.[norm(baseUrl)];
  return e && Array.isArray(e.models) ? e : null;
}

/** Fetches the list with `list` and stores it. Throws what `list` throws. */
export async function refreshModels(app: App, list: (cfg: EndpointConfig) => Promise<string[]>, cfg: EndpointConfig): Promise<string[]> {
  const models = await list(cfg);
  const all = { ...(loadLocal<Store>(app, LOCAL_KEYS.models, {}) ?? {}) };
  all[norm(cfg.baseUrl)] = { baseUrl: cfg.baseUrl, models, at: Date.now() };
  saveLocal(app, LOCAL_KEYS.models, all);
  return models;
}
