import { describe, expect, it } from 'vitest';
import { SETTINGS_VERSION, migrateSettings, reviewIntelFrom } from '../src/settingsMigration';
import { notesConfigFromSettings } from '../src/vault';
import { DEFAULT_SETTINGS } from '../src/types';

describe('migrateSettings', () => {
  it('qaSplitSuggest defaults on and a non-boolean saved value is dropped', () => {
    expect(DEFAULT_SETTINGS.qaSplitSuggest).toBe(true);
    expect('qaSplitSuggest' in migrateSettings({ qaSplitSuggest: 'yes' })!).toBe(false);
    expect(migrateSettings({ qaSplitSuggest: false })!.qaSplitSuggest).toBe(false);
  });

  it('drops the version-1 default segment values so the new defaults apply', () => {
    const out = migrateSettings({ language: 'en', maxSegmentSeconds: 300, maxSegmentBytes: 15_000_000 });
    expect(out).toEqual({ language: 'en', settingsVersion: 2 });
    expect('maxSegmentSeconds' in out!).toBe(false);
    expect('maxSegmentBytes' in out!).toBe(false);
  });

  it('keeps values the user changed', () => {
    const out = migrateSettings({ maxSegmentSeconds: 600, maxSegmentBytes: 10_000_000 });
    expect(out).toEqual({ maxSegmentSeconds: 600, maxSegmentBytes: 10_000_000, settingsVersion: 2 });
  });

  it('drops only the value that equals an old default', () => {
    expect(migrateSettings({ maxSegmentSeconds: 300, maxSegmentBytes: 10_000_000 })).toEqual({
      maxSegmentBytes: 10_000_000,
      settingsVersion: 2,
    });
  });

  it('leaves version-2 data untouched', () => {
    const saved = { settingsVersion: 2, maxSegmentSeconds: 300, maxSegmentBytes: 15_000_000 };
    expect(migrateSettings(saved)).toEqual(saved);
  });

  it('does not downgrade data written by a newer build, but still stamps old data', () => {
    expect(migrateSettings({ settingsVersion: SETTINGS_VERSION + 3, language: 'en' })?.settingsVersion).toBe(SETTINGS_VERSION + 3);
    expect(migrateSettings({ language: 'en' })?.settingsVersion).toBe(SETTINGS_VERSION);
  });

  it('new defaults apply after the merge: old default values are dropped, chosen ones win', () => {
    const merged = (saved: object) => ({ ...DEFAULT_SETTINGS, ...migrateSettings(saved) });
    expect(merged({ maxSegmentSeconds: 300, maxSegmentBytes: 15_000_000 })).toMatchObject({ maxSegmentSeconds: 900, maxSegmentBytes: 20_000_000 });
    expect(merged({ maxSegmentSeconds: 450 }).maxSegmentSeconds).toBe(450);
  });

  it('returns null for missing or non-object data', () => {
    for (const bad of [null, undefined, 'x', 5, true, []]) expect(migrateSettings(bad)).toBeNull();
  });

  it('sets the current version and does not mutate its input', () => {
    const saved = { maxSegmentSeconds: 300 };
    const out = migrateSettings(saved);
    expect(out?.settingsVersion).toBe(SETTINGS_VERSION);
    expect(saved).toEqual({ maxSegmentSeconds: 300 });
  });

  it('drops non-boolean auto-organise toggles and keeps booleans', () => {
    const bad = migrateSettings({ quickStart: 'yes', autoTitle: 1, autoCreateProject: null }) as Record<string, unknown>;
    expect('quickStart' in bad || 'autoTitle' in bad || 'autoCreateProject' in bad).toBe(false);
    const ok = migrateSettings({ quickStart: false, autoTitle: false, autoCreateProject: true }) as Record<string, unknown>;
    expect(ok).toMatchObject({ quickStart: false, autoTitle: false, autoCreateProject: true });
  });
});

describe('review intelligence settings', () => {
  it('keeps a valid saved value, cleans names, and leaves an absent value to the defaults', () => {
    const out = migrateSettings({ reviewIntel: { enabled: false, myProjects: [' 알파 ', '알파', '', 3, '베타'] } }) as Record<string, unknown>;
    expect(out.reviewIntel).toEqual({ enabled: false, myProjects: ['알파', '베타'] });
    expect('reviewIntel' in (migrateSettings({ language: 'ko' }) as Record<string, unknown>)).toBe(false);
  });

  it('replaces malformed values by the default (enabled, no projects)', () => {
    for (const bad of ['on', null, [], { enabled: 'yes', myProjects: '알파' }]) {
      const out = migrateSettings({ reviewIntel: bad }) as Record<string, unknown>;
      expect(out.reviewIntel).toEqual({ enabled: true, myProjects: [] });
    }
    expect(reviewIntelFrom(undefined)).toEqual(DEFAULT_SETTINGS.reviewIntel);
    expect(reviewIntelFrom(undefined)).not.toBe(DEFAULT_SETTINGS.reviewIntel);
    expect(reviewIntelFrom(undefined).myProjects).not.toBe(DEFAULT_SETTINGS.reviewIntel.myProjects);
  });

  it('the pipeline config follows the settings', () => {
    expect(notesConfigFromSettings(DEFAULT_SETTINGS).reviewIntel).toEqual({ enabled: true, myProjects: [] });
    const s = { ...DEFAULT_SETTINGS, reviewIntel: { enabled: false, myProjects: ['알파', ' '] } };
    expect(notesConfigFromSettings(s).reviewIntel).toEqual({ enabled: false, myProjects: ['알파'] });
  });
});

describe('autoResummarizeAfterSpeakers', () => {
  it('defaults to true; a non-boolean value is dropped, a boolean kept', () => {
    expect(DEFAULT_SETTINGS.autoResummarizeAfterSpeakers).toBe(true);
    const bad = migrateSettings({ autoResummarizeAfterSpeakers: 'no' }) as Record<string, unknown>;
    expect('autoResummarizeAfterSpeakers' in bad).toBe(false);
    expect(({ ...DEFAULT_SETTINGS, ...bad }).autoResummarizeAfterSpeakers).toBe(true);
    expect((migrateSettings({ autoResummarizeAfterSpeakers: false }) as Record<string, unknown>).autoResummarizeAfterSpeakers).toBe(false);
  });

  it('keeps a valid voiceSpeakers choice and drops an invalid value so the default applies', () => {
    expect(migrateSettings({ settingsVersion: 2, voiceSpeakers: 'off' })?.voiceSpeakers).toBe('off');
    expect(migrateSettings({ settingsVersion: 2, voiceSpeakers: 'always' })?.voiceSpeakers).toBe('always');
    const bad = migrateSettings({ settingsVersion: 2, voiceSpeakers: 'sometimes', voiceDownloadOk: 'yes' });
    expect(bad).not.toHaveProperty('voiceSpeakers');
    expect(bad).not.toHaveProperty('voiceDownloadOk');
    expect(migrateSettings({ settingsVersion: 2, voiceDownloadOk: true })?.voiceDownloadOk).toBe(true);
  });
});
