import type { ChatMessage, ChatPart, ChatRequest, ChatResult, EndpointConfig, HttpClient, HttpResponse, LlmClient } from '../types';
import { bytesToBase64 } from './base64';
import { classifyHttpError, classifyThrown, GatewayError } from './errors';
import { isTransientError, type OutageController } from './outage';
import { parseJsonLoose, validateAgainstSchema } from './schema';
import type { VisibilitySource } from './visibility';

export interface GatewayOptions {
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable randomness in [0,1) for jitter (tests). */
  random?: () => number;
  /** Total attempts including the first (default 3). */
  maxAttempts?: number;
  /** Backoff base in ms (default 1000; doubles each retry). */
  baseDelayMs?: number;
  /** Default request timeout when ChatRequest.timeoutMs is absent (default 300000). */
  defaultTimeoutMs?: number;
  /**
   * Page visibility. A network failure while the page was in the background (or any network failure that exhausted the
   * normal attempts) is retried automatically once the page is visible again, up to `maxResumeRetries` times.
   */
  visibility?: VisibilitySource;
  /** Polled while waiting for the page to come back; true ends the wait (the original error is thrown). */
  isCancelled?: () => boolean;
  /** Called with true while the client waits for the page to become visible, false afterwards. */
  onBackgroundWait?: (waiting: boolean) => void;
  /** Automatic retries after a background interruption per request (default 3). */
  maxResumeRetries?: number;
  /** Pause after the page is visible again, multiplied by the retry number (default 2000). */
  resumeDelayMs?: number;
  /**
   * Waiting state for transient failures: when the quick retries are used up on a server error, rate limit or lost
   * connection, chat requests wait (growing delays, probe before resending) instead of failing. See OutageController.
   */
  outage?: OutageController;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MAX_BACKOFF_MS = 15000;
/** Request bodies at least this long (about 1 MiB) get a status probe after a connection failure. */
const PROBE_BODY_CHARS = 1024 * 1024;

/** Base URL without trailing slashes and without a trailing /v1, so "/v1/..." can always be appended. */
export function normalizeBaseUrl(baseUrl: string): string {
  let b = baseUrl.trim().replace(/\/+$/, '');
  b = b.replace(/\/v1$/i, '');
  return b.replace(/\/+$/, '');
}

function partToWire(p: ChatPart): unknown {
  if (p.type === 'text') return { type: 'text', text: p.text };
  return { type: 'input_audio', input_audio: { data: bytesToBase64(p.bytes), format: p.format } };
}

function messageToWire(m: ChatMessage): unknown {
  return { role: m.role, content: typeof m.content === 'string' ? m.content : m.content.map(partToWire) };
}

type JsonMode = 'none' | 'schema' | 'object';

function buildBody(req: ChatRequest, mode: JsonMode): string {
  let messages = req.messages;
  if (mode === 'object' && req.jsonSchema) {
    const hint: ChatMessage = {
      role: 'system',
      content:
        'Respond with a single JSON object only (no prose, no code fence) that conforms to this JSON Schema:\n' +
        JSON.stringify(req.jsonSchema.schema),
    };
    messages = [hint, ...messages];
  }
  const body: Record<string, unknown> = { model: req.model, messages: messages.map(messageToWire) };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (mode === 'schema' && req.jsonSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: true },
    };
  } else if (mode === 'object') {
    body.response_format = { type: 'json_object' };
  }
  return JSON.stringify(body);
}

class Transport {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  readonly defaultTimeoutMs: number;
  readonly root: string;
  private readonly opts: GatewayOptions;

  constructor(private readonly http: HttpClient, private readonly cfg: EndpointConfig, opts: GatewayOptions = {}) {
    this.opts = opts;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
    this.baseDelayMs = opts.baseDelayMs ?? 1000;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 300000;
    this.root = normalizeBaseUrl(cfg.baseUrl);
  }

  /**
   * One HTTP exchange with retry; resolves with a 2xx response or throws GatewayError. With `longWait`, a transient
   * failure that outlasts the quick retries is waited out (see OutageController) before it is thrown.
   */
  async send<T>(
    method: 'GET' | 'POST',
    path: string,
    body: string | undefined,
    timeoutMs: number,
    parse: (res: HttpResponse) => T,
    maxTimeoutAttempts?: number,
    longWait = false,
  ): Promise<T> {
    const outage = longWait ? this.opts.outage : undefined;
    if (!outage) return this.sendQuick(method, path, body, timeoutMs, parse, maxTimeoutAttempts, this.maxAttempts);
    for (;;) {
      // Short bursts once an outage is known: the probe already said the server is back, so a failure is not retried at length.
      const attempts = outage.exhausted ? 1 : outage.inEpisode ? Math.min(2, this.maxAttempts) : this.maxAttempts;
      try {
        const r = await this.sendQuick(method, path, body, timeoutMs, parse, maxTimeoutAttempts, attempts);
        outage.noteSuccess();
        return r;
      } catch (e) {
        if (!outage.enabled || !isTransientError(e)) throw e;
        if (!(await outage.wait(e, () => this.probe()))) throw e;
      }
    }
  }

  /** Cheap GET /v1/models. Null = the server answers (or answers with something other than an outage). */
  async probe(): Promise<GatewayError | null> {
    let res: HttpResponse;
    try {
      res = await this.http({
        url: `${this.root}/v1/models`,
        method: 'GET',
        headers: { Authorization: `Bearer ${this.cfg.apiKey}` },
        timeoutMs: 10000,
      });
    } catch (e) {
      let err: GatewayError;
      try {
        err = classifyThrown(e);
      } catch {
        return null; // a bug of ours, not the server: let the real request surface it
      }
      return new GatewayError('network', { detail: err.detail ?? err.kind });
    }
    if (res.status >= 200 && res.status < 300) return null;
    return classifyHttpError(res.status, res.text ?? '', this.cfg.apiKey, res.headers?.['retry-after']);
  }

  private async sendQuick<T>(
    method: 'GET' | 'POST',
    path: string,
    body: string | undefined,
    timeoutMs: number,
    parse: (res: HttpResponse) => T,
    maxTimeoutAttempts: number | undefined,
    attempts: number,
  ): Promise<T> {
    let last: GatewayError | undefined;
    let timeouts = 0;
    let resumes = 0;
    const vis = this.opts.visibility;
    const maxResumes = this.opts.maxResumeRetries ?? 3;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const hiddenBefore = vis?.hiddenCount() ?? 0;
      try {
        return parse(await this.once(method, path, body, timeoutMs));
      } catch (e) {
        const err = classifyThrown(e);
        last = err;
        if (err.kind === 'timeout') timeouts++;
        if (vis && resumes < maxResumes && (err.kind === 'network' || err.kind === 'timeout')) {
          const hiddenDuring = !vis.isVisible() || vis.hiddenCount() !== hiddenBefore;
          if (hiddenDuring || (err.kind === 'network' && attempt === attempts)) {
            resumes++;
            if (!(await this.waitForForeground(vis, resumes))) throw err;
            if (err.kind === 'timeout') timeouts = Math.max(0, timeouts - 1);
            attempt--; // an interrupted attempt does not use up the normal ones
            continue;
          }
        }
        if (!err.retryable || attempt === attempts) throw err;
        if (err.kind === 'timeout' && maxTimeoutAttempts !== undefined && timeouts >= Math.max(1, maxTimeoutAttempts)) throw err;
        const exp = Math.min(this.baseDelayMs * 2 ** (attempt - 1), MAX_BACKOFF_MS);
        const jittered = exp * (0.5 + this.random() * 0.5);
        const wait = Math.max(jittered, Math.min(err.retryAfterMs ?? 0, 30000));
        await this.sleep(Math.round(wait));
      }
    }
    throw last ?? new GatewayError('network');
  }

  /** Waits (cancellably) until the page is visible, then pauses briefly. False when cancelled. */
  private async waitForForeground(vis: VisibilitySource, resumeNo: number): Promise<boolean> {
    const cancelled = (): boolean => this.opts.isCancelled?.() === true;
    let announced = false;
    try {
      while (!vis.isVisible()) {
        if (cancelled()) return false;
        if (!announced) {
          announced = true;
          this.opts.onBackgroundWait?.(true);
        }
        await Promise.race([vis.waitVisible(), this.sleep(500)]);
      }
    } finally {
      if (announced) this.opts.onBackgroundWait?.(false);
    }
    if (cancelled()) return false;
    await this.sleep((this.opts.resumeDelayMs ?? 2000) * resumeNo);
    return !cancelled();
  }

  /**
   * A gateway that rejects a request early (503 auth_unavailable, 401...) closes the connection while a large body is
   * still being sent, which the platform reports as a broken pipe: no response, so it looks like a network failure.
   * A cheap GET shows what the gateway really says; its HTTP error replaces the misleading network error.
   */
  private async explainNetworkFailure(original: GatewayError): Promise<void> {
    let probe: HttpResponse;
    try {
      probe = await this.http({
        url: `${this.root}/v1/models`,
        method: 'GET',
        headers: { Authorization: `Bearer ${this.cfg.apiKey}` },
        timeoutMs: 10000,
      });
    } catch {
      return; // the gateway is really unreachable
    }
    if (probe.status >= 200 && probe.status < 300) return;
    const real = classifyHttpError(probe.status, probe.text ?? '', this.cfg.apiKey, probe.headers?.['retry-after']);
    throw new GatewayError(real.kind, {
      ...(real.status !== undefined ? { status: real.status } : {}),
      detail: `${real.detail ?? ''} (upload cut: ${original.detail ?? 'no response'})`.trim(),
      ...(real.retryAfterMs !== undefined ? { retryAfterMs: real.retryAfterMs } : {}),
    });
  }

  private async once(method: 'GET' | 'POST', path: string, body: string | undefined, timeoutMs: number): Promise<HttpResponse> {
    let res: HttpResponse;
    try {
      res = await this.http({
        url: `${this.root}${path}`,
        method,
        headers: {
          Authorization: `Bearer ${this.cfg.apiKey}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body,
        // timers and AbortSignal.timeout() accept whole milliseconds only
        timeoutMs: Number.isFinite(timeoutMs) ? Math.max(1, Math.round(timeoutMs)) : timeoutMs,
      });
    } catch (e) {
      const err = classifyThrown(e);
      if (err.kind === 'network' && method === 'POST' && body !== undefined && body.length >= PROBE_BODY_CHARS) await this.explainNetworkFailure(err);
      throw err;
    }
    if (res.status >= 200 && res.status < 300) return res;
    throw classifyHttpError(res.status, res.text ?? '', this.cfg.apiKey, res.headers?.['retry-after']);
  }
}

function extractContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const t = content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
    return t || null;
  }
  return null;
}

/** Finish reasons that mean the model ended normally (an empty answer then means it had nothing to say). */
const NORMAL_FINISH = new Set(['stop', 'end_turn', 'eos']);

function parseChatResponse(res: HttpResponse, allowEmpty = false): ChatResult {
  let j: any;
  try {
    j = JSON.parse(res.text);
  } catch {
    throw new GatewayError('invalid_response', { status: res.status, detail: 'body is not JSON' });
  }
  const text = extractContent(j?.choices?.[0]?.message?.content);
  const rawFinish = j?.choices?.[0]?.finish_reason;
  const finishReason = typeof rawFinish === 'string' && rawFinish !== '' ? rawFinish : undefined;
  if (text === null || text === '') {
    // Cut at the token limit before any text: retrying the same request would hit the same limit.
    // Only the transcription caller (allowEmpty) treats it as final; other callers keep the retried "empty completion".
    if (finishReason === 'length' && allowEmpty) throw new GatewayError('invalid_response', { status: res.status, detail: 'length', retryable: false });
    if (!(allowEmpty && (finishReason === undefined || NORMAL_FINISH.has(finishReason.toLowerCase())))) {
      throw new GatewayError('invalid_response', { status: res.status, detail: 'empty completion', retryable: true });
    }
  }
  const result: ChatResult = { text: text ?? '' };
  if (finishReason !== undefined) result.finishReason = finishReason;
  const u = j?.usage;
  if (u && (typeof u.prompt_tokens === 'number' || typeof u.completion_tokens === 'number')) {
    result.usage = { promptTokens: Number(u.prompt_tokens ?? 0), completionTokens: Number(u.completion_tokens ?? 0) };
  }
  return result;
}

/** Creates an LlmClient on top of the injected HttpClient (POST /v1/chat/completions). */
export function createLlmClient(http: HttpClient, cfg: EndpointConfig, opts: GatewayOptions = {}): LlmClient {
  const transport = new Transport(http, cfg, opts);
  /** Models for which the gateway rejected json_schema; we go straight to json_object. */
  const schemaUnsupported = new Set<string>();

  async function call(req: ChatRequest, mode: JsonMode): Promise<ChatResult> {
    return transport.send(
      'POST',
      '/v1/chat/completions',
      buildBody(req, mode),
      req.timeoutMs ?? transport.defaultTimeoutMs,
      (res) => parseChatResponse(res, req.allowEmpty === true),
      req.maxTimeoutAttempts,
      true,
    );
  }

  return {
    async chat(req: ChatRequest): Promise<ChatResult> {
      if (!req.jsonSchema) return call(req, 'none');
      let mode: JsonMode = schemaUnsupported.has(req.model) ? 'object' : 'schema';
      let result: ChatResult;
      try {
        result = await call(req, mode);
      } catch (e) {
        if (mode === 'schema' && e instanceof GatewayError && e.kind === 'bad_request' && (e.status === 400 || e.status === 422)) {
          schemaUnsupported.add(req.model);
          mode = 'object';
          result = await call(req, mode);
        } else {
          throw e;
        }
      }
      let json: unknown;
      try {
        json = parseJsonLoose(result.text);
      } catch {
        throw new GatewayError('invalid_response', { detail: 'reply is not valid JSON' });
      }
      const err = validateAgainstSchema(req.jsonSchema.schema, json);
      if (err) throw new GatewayError('invalid_response', { detail: `schema mismatch ${err}` });
      return { ...result, json };
    },
  };
}

/** GET /v1/models, for a "test connection" button. Returns the sorted model ids. */
export async function listModels(http: HttpClient, cfg: EndpointConfig, opts: GatewayOptions = {}): Promise<string[]> {
  const transport = new Transport(http, cfg, opts);
  const { res, j } = await transport.send('GET', '/v1/models', undefined, 30000, (res) => {
    try {
      return { res, j: JSON.parse(res.text) as any };
    } catch {
      throw new GatewayError('invalid_response', { status: res.status, detail: 'body is not JSON' });
    }
  });
  const arr: unknown = Array.isArray(j) ? j : j?.data;
  if (!Array.isArray(arr)) throw new GatewayError('invalid_response', { status: res.status, detail: 'no model list' });
  const ids = arr
    .map((m) => (typeof m === 'string' ? m : (m as { id?: unknown })?.id))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return [...new Set(ids)].sort();
}
