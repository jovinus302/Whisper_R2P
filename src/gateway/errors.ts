export type GatewayErrorKind =
  | 'auth'
  | 'too_large'
  | 'budget'
  | 'model_not_allowed'
  | 'rate_limited'
  | 'timeout'
  | 'network'
  | 'bad_request'
  | 'server'
  | 'invalid_response';

const USER_MESSAGES: Record<GatewayErrorKind, string> = {
  auth: 'API 키가 올바르지 않거나 권한이 없습니다. 설정에서 API 키를 확인해 주세요.',
  too_large: '오디오 구간이 너무 커서 전송할 수 없습니다. 구간 길이를 줄여 주세요.',
  budget: '사용 한도(예산)를 초과했습니다. 관리자에게 문의해 주세요.',
  model_not_allowed: '선택한 모델을 사용할 수 없습니다. 설정에서 다른 모델을 선택해 주세요.',
  rate_limited: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.',
  timeout: '응답 시간이 초과되었습니다. 네트워크 상태를 확인하고 다시 시도해 주세요.',
  network: '네트워크 오류로 서버에 연결하지 못했습니다. 연결 상태를 확인해 주세요.',
  bad_request: '요청이 올바르지 않습니다. 모델 설정을 확인해 주세요.',
  server: '서버에 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.',
  invalid_response: '서버 응답을 해석할 수 없습니다. 잠시 후 다시 시도해 주세요.',
};

const RETRYABLE: ReadonlySet<GatewayErrorKind> = new Set(['rate_limited', 'server', 'network', 'timeout']);

/** Single error type of the gateway client. Never carries the API key or the request body. */
export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status: number | undefined;
  readonly userMessage: string;
  /** Server-suggested wait before retrying (Retry-After), if any. */
  readonly retryAfterMs: number | undefined;
  /** Short reason (server message or client-side cause such as `length`), without secrets. */
  readonly detail: string | undefined;

  private readonly forceRetry: boolean | undefined;

  constructor(kind: GatewayErrorKind, opts: { status?: number; detail?: string; retryAfterMs?: number; retryable?: boolean } = {}) {
    const detail = opts.detail ? `: ${opts.detail.slice(0, 200)}` : '';
    super(`Gateway ${kind}${opts.status !== undefined ? ` (HTTP ${opts.status})` : ''}${detail}`);
    this.name = 'GatewayError';
    this.kind = kind;
    this.status = opts.status;
    this.userMessage = USER_MESSAGES[kind];
    this.retryAfterMs = opts.retryAfterMs;
    this.detail = opts.detail ? opts.detail.slice(0, 200) : undefined;
    this.forceRetry = opts.retryable;
  }

  get retryable(): boolean {
    return this.forceRetry ?? RETRYABLE.has(this.kind);
  }
}

/** Server error message (response side only), with the key redacted. */
export function extractErrorDetail(bodyText: string, apiKey: string): string {
  let msg = '';
  try {
    const j = JSON.parse(bodyText);
    const e = j?.error ?? j;
    msg = [e?.code, e?.type, typeof e?.message === 'string' ? e.message : ''].filter(Boolean).join(' ');
  } catch {
    msg = bodyText.slice(0, 120);
  }
  msg = msg.replace(/\s+/g, ' ').trim();
  if (apiKey) msg = msg.split(apiKey).join('***');
  return msg;
}

/** Maps a non-2xx response to a GatewayError kind. */
export function classifyHttpError(status: number, bodyText: string, apiKey: string, retryAfter?: string): GatewayError {
  const detail = extractErrorDetail(bodyText, apiKey);
  const hay = `${detail} ${bodyText.slice(0, 500)}`.toLowerCase();
  const retryAfterMs = parseRetryAfter(retryAfter);
  const mk = (k: GatewayErrorKind) => new GatewayError(k, { status, detail, retryAfterMs });
  if (hay.includes('budget')) return mk('budget');
  if (status === 401) return mk('auth');
  if (status === 413 || hay.includes('request_too_large')) return mk('too_large');
  if (
    hay.includes('pricing_unavailable') ||
    hay.includes('model_not_allowed') ||
    hay.includes('model_not_found') ||
    /not allowed to (access|use)/.test(hay) ||
    (status === 403 && hay.includes('model'))
  ) {
    return mk('model_not_allowed');
  }
  if (status === 403) return mk('auth');
  if (status === 429) return mk('rate_limited');
  if (status === 408) return mk('timeout');
  if (status >= 500) return mk('server');
  return mk('bad_request');
}

function parseRetryAfter(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  return undefined;
}

/** Maps an exception thrown by the injected HttpClient (timeout/network). Rethrows programming errors (TypeError/RangeError that are no fetch failure). */
export function classifyThrown(e: unknown): GatewayError {
  if (e instanceof GatewayError) return e;
  const name = e instanceof Error ? e.name : '';
  const msg = e instanceof Error ? e.message : String(e);
  if (name === 'AbortError' || name === 'TimeoutError' || msg.startsWith('요청 시간 초과') || /time(d)? ?out|ETIMEDOUT/i.test(msg)) {
    return new GatewayError('timeout');
  }
  // A bug in our own code (bad argument, out-of-range value) is not a connectivity problem: let it surface as it is.
  if ((e instanceof TypeError || e instanceof RangeError) && !FETCH_FAILURE.test(msg)) throw e;
  // The wrapped message (host + cause such as "Broken pipe") names the failure; it never holds headers or bodies.
  return new GatewayError('network', { detail: msg.replace(/\s+/g, ' ').trim() });
}

/** Messages of the TypeErrors that fetch implementations raise for connection failures. */
const FETCH_FAILURE = /fetch|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|certificate|ssl|tls|load failed|failed to/i;
