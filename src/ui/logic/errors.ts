import { FinalizeCancelledError } from '../../app';
import { AudioFormatError } from '../../audio';
import { GatewayError, type GatewayErrorKind } from '../../gateway';
import {
  ApprovalError,
  CanonicalLockedError,
  InvalidInputError,
  LlmCallError,
  LlmOutputError,
  NoteNotFoundError,
  NoteParseError,
  NotesError,
  VaultWriteError,
} from '../../vault';

export type ErrorAction = 'open-settings' | 'retry' | 'pick-file' | 'none';
export interface FriendlyError {
  /** One Korean sentence: what happened. */
  message: string;
  /** One Korean sentence: what to do now ('' when nothing). */
  next: string;
  action: ErrorAction;
  /** Technical detail for a collapsed "자세히" block (the original message chain). */
  detail: string;
}

type Row = Omit<FriendlyError, 'detail'>;

const GATEWAY_ROWS: Record<GatewayErrorKind, Row> = {
  auth: { message: 'API 키가 올바르지 않거나 권한이 없습니다.', next: '설정에서 API 키를 다시 확인해 주세요.', action: 'open-settings' },
  model_not_allowed: { message: '설정한 모델을 이 서버에서 쓸 수 없습니다.', next: '설정에서 목록에 있는 모델을 골라 주세요.', action: 'open-settings' },
  bad_request: { message: '서버가 요청을 거절했습니다.', next: '설정의 모델 이름과 서버 주소를 확인해 주세요.', action: 'open-settings' },
  too_large: {
    message: '녹음 구간이 너무 커서 보낼 수 없습니다.',
    next: '설정 > 고급에서 구간 최대 길이를 줄인 뒤 다시 시도해 주세요.',
    action: 'open-settings',
  },
  budget: { message: '사용 한도를 초과했습니다.', next: '관리자에게 한도를 문의해 주세요.', action: 'none' },
  rate_limited: { message: '요청이 너무 많아 서버가 잠시 막았습니다.', next: '1~2분 뒤 다시 시도해 주세요.', action: 'retry' },
  timeout: { message: '서버 응답이 너무 늦습니다.', next: '네트워크를 확인하고 다시 시도해 주세요. 끝난 부분은 다시 하지 않습니다.', action: 'retry' },
  network: { message: '서버에 연결하지 못했습니다.', next: 'Wi-Fi/사내망 연결을 확인하고 다시 시도해 주세요.', action: 'retry' },
  server: { message: '서버에 일시적인 오류가 있습니다.', next: '잠시 후 다시 시도해 주세요.', action: 'retry' },
  invalid_response: {
    message: '서버 응답을 해석하지 못했습니다.',
    next: '잠시 후 다시 시도해 주세요. 계속되면 다른 모델을 골라 보세요.',
    action: 'retry',
  },
};

const GENERIC_ROW: Row = {
  message: '예상하지 못한 오류가 발생했습니다.',
  next: "다시 시도해 보고, 계속되면 '자세히' 내용을 전달해 주세요.",
  action: 'retry',
};

function msgOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string') return (e as { message: string }).message;
  return String(e);
}

function chainOf(e: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur !== undefined && cur !== null; i++) {
    out.push(cur);
    cur = typeof cur === 'object' ? (cur as { cause?: unknown }).cause : undefined;
  }
  return out;
}

function isGateway(e: unknown): e is GatewayError {
  return e instanceof GatewayError || (!!e && typeof e === 'object' && (e as { name?: unknown }).name === 'GatewayError');
}

function isNetworkTypeError(e: unknown): boolean {
  return e instanceof TypeError && /fetch|network/i.test(e.message);
}

function specific(e: unknown): Row | null {
  if (e instanceof AudioFormatError) return { message: e.message, next: 'm4a(AAC) 녹음 파일을 골라 주세요.', action: 'pick-file' };
  if (e instanceof FinalizeCancelledError) return { message: '취소했습니다.', next: '', action: 'none' };
  if (e instanceof LlmOutputError)
    return { message: 'AI가 정해진 형식으로 답하지 않았습니다.', next: '다시 시도해 주세요. 계속되면 설정에서 다른 모델을 골라 보세요.', action: 'retry' };
  if (e instanceof CanonicalLockedError)
    return {
      message: '검토 완료(reviewed)로 표시된 정리본은 바꾸지 않습니다.',
      next: '바꾸려면 회의 노트 속성의 status를 auto로 바꾼 뒤 다시 시도해 주세요.',
      action: 'none',
    };
  if (e instanceof NoteNotFoundError) return { message: '노트를 찾을 수 없습니다.', next: '노트가 옮겨지거나 지워졌는지 확인해 주세요.', action: 'none' };
  if (e instanceof NoteParseError)
    return {
      message: '노트 형식을 읽지 못했습니다.',
      next: '노트의 관리 영역(r2p 주석으로 둘러싼 부분)을 지우거나 고치지 않았는지 확인해 주세요.',
      action: 'none',
    };
  if (e instanceof VaultWriteError)
    return { message: '볼트에 저장하지 못했습니다.', next: '저장 공간과 동기화 상태를 확인한 뒤 다시 시도해 주세요.', action: 'retry' };
  if (e instanceof ApprovalError) return { message: '제안 목록이 바뀌었습니다.', next: '조언을 다시 받은 뒤 반영해 주세요.', action: 'none' };
  if (e instanceof InvalidInputError || (e instanceof NotesError && e.code === 'invalid-input')) return { message: e.message, next: '', action: 'none' };
  return null;
}

export function friendlyError(e: unknown): FriendlyError {
  const chain = chainOf(e);
  const detail = chain.map(msgOf).join(' <- ');
  const gw = chain.find(isGateway);
  if (gw) return { ...(GATEWAY_ROWS[gw.kind] ?? GENERIC_ROW), detail };
  for (const c of chain) {
    const row = specific(c);
    if (row) return { ...row, detail };
  }
  if (chain.some((c) => c instanceof LlmCallError))
    return { message: 'AI 서버 호출에 실패했습니다.', next: '잠시 후 다시 시도해 주세요.', action: 'retry', detail };
  if (chain.some(isNetworkTypeError)) return { ...GATEWAY_ROWS.network, detail };
  return { ...GENERIC_ROW, detail };
}

/** For strings stored per failed segment, e.g. "Gateway timeout" or "Gateway auth (HTTP 401): ...". */
export function friendlySegmentError(raw: string): FriendlyError {
  const m = /^Gateway (\w+)/.exec(raw);
  const row = m ? GATEWAY_ROWS[m[1] as GatewayErrorKind] : undefined;
  return { ...(row ?? GENERIC_ROW), detail: raw };
}

/** Next-step text of a partly failed transcription: a gateway-side error is not a network problem. */
export function partialNext(error: string): string {
  if (/Gateway (server|rate_limited)|HTTP 5\d\d|HTTP 429/.test(error)) {
    return '서버(게이트웨이)가 일시적으로 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요. 끝난 구간은 다시 하지 않습니다.';
  }
  if (/Gateway auth|HTTP 40[13]/.test(error)) return 'API 키 또는 권한을 확인해 주세요. 끝난 구간은 다시 하지 않습니다.';
  return '네트워크를 확인하고 다시 시도해 주세요. 끝난 구간은 다시 하지 않습니다.';
}
