import type { AudioCache } from '../jobs/audioCache';
import type { JobStore } from '../jobs/store';
import type { VoiceDeps } from '../voice/runVoice';
import type { LlmClient, R2PSettings, VaultAdapter } from '../types';
import { notesConfigFromSettings, type NotesConfig } from '../vault';

/** Everything the controller layer needs; all injectable so it runs under Node with fakes. */
export interface AppDeps {
  vault: VaultAdapter;
  /** Summaries, project classification, advice and questions. */
  llm: LlmClient;
  /** Audio transcription. Same object as `llm` when both endpoints are identical. */
  transcribeLlm: LlmClient;
  jobs: JobStore;
  /** Temporary copy of the audio of unfinished jobs; absent = no copies are kept. */
  audioCache?: AudioCache;
  settings: R2PSettings;
  /** Speaker matching by voice; absent = never runs. */
  voice?: VoiceDeps;
  now: () => Date;
  /** Called after settings fields were changed by the controller (e.g. `scaffolded`), so the host can persist them. */
  persistSettings?: () => Promise<void>;
}

export function notesConfig(settings: R2PSettings): NotesConfig {
  return notesConfigFromSettings(settings);
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
