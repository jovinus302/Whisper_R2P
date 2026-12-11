import { DEFAULT_SETTINGS, type R2PSettings, type ReviewIntelSettings } from './types';

export const SETTINGS_VERSION = 2;

/** Defaults of settings version 1. A saved value equal to one of these was never chosen by the user. */
const V1_DEFAULT_SEGMENT_SECONDS = 300;
const V1_DEFAULT_SEGMENT_BYTES = 15_000_000;

/**
 * Upgrades saved plugin data before it is merged over DEFAULT_SETTINGS. Values equal to an older default are dropped so
 * the new default applies; values the user changed are kept. Pure (no Obsidian imports).
 */
export function migrateSettings(saved: unknown): Partial<R2PSettings> | null {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
  const s: Record<string, unknown> = { ...(saved as Record<string, unknown>) };
  const v = typeof s.settingsVersion === 'number' ? s.settingsVersion : 1;
  if (v < 2) {
    if (s.maxSegmentSeconds === V1_DEFAULT_SEGMENT_SECONDS) delete s.maxSegmentSeconds;
    if (s.maxSegmentBytes === V1_DEFAULT_SEGMENT_BYTES) delete s.maxSegmentBytes;
  }
  if (typeof s.keepAudioCopy !== 'boolean') delete s.keepAudioCopy; // not a toggle value: the default applies
  for (const k of ['autoTitle', 'autoCreateProject', 'autoResummarizeAfterSpeakers', 'quickStart', 'glossaryAutoFix', 'qaSplitSuggest']) if (typeof s[k] !== 'boolean') delete s[k];
  if (s.voiceSpeakers !== 'auto' && s.voiceSpeakers !== 'always' && s.voiceSpeakers !== 'off') delete s.voiceSpeakers;
  if (typeof s.voiceDownloadOk !== 'boolean') delete s.voiceDownloadOk;
  if (s.reviewIntel !== undefined) s.reviewIntel = reviewIntelFrom(s.reviewIntel);
  s.settingsVersion = Math.max(v, SETTINGS_VERSION); // data written by a newer build keeps its version
  return s as Partial<R2PSettings>;
}

/**
 * A complete, valid Review Intelligence setting from saved data (anything else -> the default): `enabled` must be a
 * boolean, `myProjects` a list of non-empty names (trimmed, duplicates dropped).
 */
export function reviewIntelFrom(saved: unknown): ReviewIntelSettings {
  const d = DEFAULT_SETTINGS.reviewIntel;
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { enabled: d.enabled, myProjects: [...d.myProjects] };
  const o = saved as Record<string, unknown>;
  const myProjects: string[] = [];
  if (Array.isArray(o.myProjects)) {
    for (const p of o.myProjects) {
      if (typeof p !== 'string') continue;
      const t = p.trim();
      if (t !== '' && !myProjects.includes(t)) myProjects.push(t);
    }
  }
  return { enabled: typeof o.enabled === 'boolean' ? o.enabled : d.enabled, myProjects };
}
