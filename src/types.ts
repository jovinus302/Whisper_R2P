/** Minimal Blob abstraction so modules work with browser Blob, Node Buffer wrappers and test fakes. */
export interface BlobLike {
  readonly size: number;
  slice(start?: number, end?: number): BlobLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** An input audio file picked by the user. */
export interface AudioSource {
  blob: BlobLike;
  name: string;
  lastModified: number;
}

/** Parsed metadata of an m4a/AAC recording. */
export interface AudioInfo {
  container: 'm4a';
  codec: 'aac';
  durationSec: number;
  sampleRate: number;
  channels: number;
  frameCount: number;
  bytesPerSecond: number;
  fingerprint: string;
}

/** firstFrame includes the overlap lead; lastFrame is exclusive. startSec is the true start (after the lead). */
export interface SegmentPlanItem {
  index: number;
  startSec: number;
  endSec: number;
  leadOverlapSec: number;
  firstFrame: number;
  lastFrame: number;
  /** Set only on items made by splitting a planned item (1 = split once). The planner never sets it. */
  splitDepth?: number;
}

/** Full segmentation plan for one recording. */
export interface SegmentPlan {
  items: SegmentPlanItem[];
  maxSegmentSeconds: number;
  overlapSeconds: number;
}

/** A cut audio segment ready for upload. */
export interface AudioSegment {
  plan: SegmentPlanItem;
  bytes: Uint8Array;
  mime: 'audio/aac';
  fileName: string;
}

/** A single spoken line. */
export interface Utterance {
  startSec: number;
  speaker: string | null;
  text: string;
}

/** Quality problems detected in a transcribed segment (see transcript/quality). */
export type QualityFlag = 'truncated' | 'collapsed' | 'repeated';

/** Metrics and flags of one transcribed segment. A clean result has `flags: []`. */
export interface SegmentQuality {
  flags: QualityFlag[];
  finishReason?: string;
  /** Seconds between the start of the last utterance and the end of the clip (the clip length when there is none). */
  tailGapSec: number;
  utterancesPerMin: number;
  charsPerMin: number;
  /** Share (0..1) of all characters held by the longest utterance. */
  maxUtteranceShare: number;
}

/** Transcription result of one segment. */
export interface SegmentTranscript {
  index: number;
  utterances: Utterance[];
  rawText: string;
  model: string;
  /** Provider finish reason of the reply (`length` = cut off at the token limit). */
  finishReason?: string;
  quality?: SegmentQuality;
}

/** A time range for which no transcript is available. */
export interface TranscriptGap {
  startSec: number;
  endSec: number;
  reason: string;
}

/** Merged transcript of a whole meeting. */
export interface Transcript {
  utterances: Utterance[];
  durationSec: number;
  model: string;
  source: 'gateway' | 'import';
  gaps: TranscriptGap[];
}

/** Platform-neutral HTTP request (implemented via Obsidian requestUrl or fetch). */
export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  timeoutMs?: number;
}

/** Platform-neutral HTTP response. */
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

/** Injectable HTTP transport. */
export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

/** One part of a multimodal chat message. */
export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'audio'; bytes: Uint8Array; format: 'mp3' | 'wav' };

/** Chat message (OpenAI-compatible shape). */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatPart[];
}

/** Chat completion request. */
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  jsonSchema?: { name: string; schema: object };
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Cap on HTTP attempts that end in a timeout (other retryable errors keep the client's attempt limit). */
  maxTimeoutAttempts?: number;
  /** Return an empty completion with a normal finish reason as an empty `text` instead of a retryable error. */
  allowEmpty?: boolean;
}

/** Chat completion result. */
export interface ChatResult {
  text: string;
  json?: unknown;
  usage?: { promptTokens: number; completionTokens: number };
  /** Provider finish reason of the first choice (`stop`, `length`, ...), when reported. */
  finishReason?: string;
}

/** LLM client abstraction. */
export interface LlmClient {
  chat(req: ChatRequest): Promise<ChatResult>;
}

/** Vault access abstraction (backed by Obsidian's adapter, or in-memory in tests). */
export interface VaultAdapter {
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(folder: string): Promise<string[]>;
  mkdirp(folder: string): Promise<void>;
  /** Moves a file to Obsidian's configured trash. Optional: absent in minimal adapters. */
  trash?(path: string): Promise<void>;
  /** Removes a folder only when it holds nothing (never recursive). Resolves true when it was removed. Optional. */
  rmdirIfEmpty?(folder: string): Promise<boolean>;
}

/** Metadata describing a meeting note. */
export interface MeetingMeta {
  title: string;
  date: string;
  startTime?: string;
  durationMin?: number;
  project?: string;
  attendees: string[];
  sourceFile?: string;
  fingerprint?: string;
  /** True when `title` is a placeholder (file name / default), not typed by the user. */
  autoTitle?: boolean;
  /** Meeting kind picked by the user (manual); absent/empty = decided automatically. */
  kind?: string | null;
  /** 'minutes' = already-written minutes imported as the meeting's source (no transcript). */
  sourceKind?: 'minutes';
  /** Minutes import only: 'verbatim' = store the text as-is, no model call (new notes only). */
  minutesMode?: 'restructure' | 'verbatim';
  /** Minutes import only: user-given role -> person name (e.g. { PM: '한새봄' }); stored as `role_map` in the note. */
  roleMap?: Record<string, string>;
}

/** Endpoint base URL and key. */
export interface EndpointConfig {
  baseUrl: string;
  apiKey: string;
}

/** Review Intelligence settings. */
export interface ReviewIntelSettings {
  /** Run the review stage after each processed meeting. */
  enabled: boolean;
  /** The user's own project(s); cross-project analysis runs only when this is non-empty. */
  myProjects: string[];
}

/** Plugin settings. */
export interface R2PSettings {
  transcribe: EndpointConfig & { model: string };
  llm: EndpointConfig & { summarizeModel: string; lightModel: string; adviseModel: string };
  language: string;
  outputLanguage: string;
  maxSegmentSeconds: number;
  maxSegmentBytes: number;
  overlapSeconds: number;
  rootFolder: string;
  recentMeetings: number;
  maxPromptChars: number;
  saveTranscript: boolean;
  /** Minutes the plugin keeps retrying by itself while the server is down (5xx, rate limit, no connection). 0 = off. */
  outageRetryMinutes: number;
  /** Keep a temporary copy of the recording in the plugin folder while its job is unfinished, so resuming needs no file picker. */
  keepAudioCopy: boolean;
  /** Let the summarizer name a meeting whose title was left empty or is just the file name. */
  autoTitle: boolean;
  /** Create a new project automatically when no existing one fits and the meeting clearly is about a new one. */
  autoCreateProject: boolean;
  /** Re-make the summary once, automatically, when every speaker of a meeting summarized under generic labels got a name. */
  autoResummarizeAfterSpeakers: boolean;
  /**
   * Experimental: re-assign speaker labels from the voices (local embedding model) after transcription.
   * 'auto' = recordings of two or more segments, 'always' = also single-segment ones, 'off' = keep the model's labels.
   */
  voiceSpeakers: 'auto' | 'always' | 'off';
  /** The one-time confirmation to download the voice model files (about 40 MB) was given on this device. */
  voiceDownloadOk: boolean;
  /** Suggest splitting blocks where a question and another voice's answer were merged (button + pre-selected cuts). */
  qaSplitSuggest: boolean;
  /** Start processing as soon as a recording is picked (details stay under a collapsed section). */
  quickStart: boolean;
  /** Replace the glossary's wrong forms by the right ones in new transcripts (before summary, title and project choice). */
  glossaryAutoFix: boolean;
  /** Extra vocabulary of THIS device only (data.json is not synced); the vault glossary note is shared. */
  glossary: string[];
  /** Review Intelligence: review signals after each processed meeting, applied to the user's own projects. */
  reviewIntel: ReviewIntelSettings;
  /** Set after the vault folder structure was created once (scaffoldVault is create-only, so rerunning is harmless). */
  scaffolded: boolean;
  /** Schema version of the saved settings (see settingsMigration). */
  /** Stamped by `migrateSettings` only; absent in DEFAULT_SETTINGS. */
  settingsVersion?: number;
}

/** Default settings. */
export const DEFAULT_SETTINGS: R2PSettings = {
  transcribe: {
    baseUrl: 'https://sr-aic-llm-proxy.lit.ovh',
    apiKey: '',
    model: 'gemini/gemini-3.5-flash',
  },
  llm: {
    baseUrl: 'https://sr-aic-llm-proxy.lit.ovh',
    apiKey: '',
    summarizeModel: 'gpt-5.4',
    lightModel: 'gpt-5.4-mini',
    adviseModel: 'gpt-5.4',
  },
  language: 'ko',
  outputLanguage: 'ko',
  maxSegmentSeconds: 900,
  maxSegmentBytes: 20_000_000,
  overlapSeconds: 8,
  rootFolder: 'R2P',
  recentMeetings: 3,
  maxPromptChars: 40000,
  saveTranscript: true,
  outageRetryMinutes: 60,
  keepAudioCopy: true,
  autoTitle: true,
  autoCreateProject: true,
  autoResummarizeAfterSpeakers: true,
  quickStart: true,
  glossaryAutoFix: true,
  voiceSpeakers: 'auto',
  voiceDownloadOk: false,
  qaSplitSuggest: true,
  glossary: [],
  reviewIntel: { enabled: true, myProjects: [] },
  scaffolded: false,
};
