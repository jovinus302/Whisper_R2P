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

/** Transcription result of one segment. */
export interface SegmentTranscript {
  index: number;
  utterances: Utterance[];
  rawText: string;
  model: string;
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
}

/** Chat completion result. */
export interface ChatResult {
  text: string;
  json?: unknown;
  usage?: { promptTokens: number; completionTokens: number };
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
}

/** Endpoint base URL and key. */
export interface EndpointConfig {
  baseUrl: string;
  apiKey: string;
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
  /** Default vocabulary handed to transcription as hints (project glossaries are added on top). */
  glossary: string[];
  /** Set after the vault folder structure was created once (scaffoldVault is create-only, so rerunning is harmless). */
  scaffolded: boolean;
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
  maxSegmentSeconds: 300,
  maxSegmentBytes: 15_000_000,
  overlapSeconds: 8,
  rootFolder: 'R2P',
  recentMeetings: 3,
  maxPromptChars: 40000,
  saveTranscript: true,
  glossary: [],
  scaffolded: false,
};
