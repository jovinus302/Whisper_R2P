import { GatewayError } from '../gateway/errors';
import { SegmentReplyError } from '../transcript/replyError';

/**
 * What a failed segment request means for the next step:
 *  - `size`: the request was refused for its size or length; a smaller input can fix it.
 *  - `timeout`: no answer in time (the client already tried again); a smaller input is faster.
 *  - `reply`: an answer that is not a transcript, or an unusable gateway response; the same request may work again.
 *  - `truncated`: the reply was cut at the token limit before any text came back.
 *  - `fatal`: nothing a smaller or repeated request can fix (auth, budget, model, rate limit, network, unknown).
 */
export type SegmentFailureKind = 'size' | 'timeout' | 'reply' | 'truncated' | 'fatal';

/** A 400 whose detail talks about size or length is a payload refusal, not a broken request... */
const SIZE_DETAIL = /too large|too long|exceed|maximum|context_length|duration|token limit/i;
/** ...unless it also complains about the format or a value, which no smaller input fixes. */
const NOT_SIZE_DETAIL = /format|invalid value|unsupported/i;

/** The single place that decides how a failed segment request is handled. */
export function classifySegmentFailure(e: unknown): { kind: SegmentFailureKind; detail: string } {
  const detail = e instanceof Error ? e.message : String(e);
  if (e instanceof SegmentReplyError) return { kind: 'reply', detail };
  if (e instanceof GatewayError) {
    switch (e.kind) {
      case 'too_large':
        return { kind: 'size', detail };
      case 'bad_request':
        return { kind: SIZE_DETAIL.test(e.detail ?? '') && !NOT_SIZE_DETAIL.test(e.detail ?? '') ? 'size' : 'fatal', detail };
      case 'timeout':
        return { kind: 'timeout', detail };
      case 'invalid_response':
        return { kind: e.detail === 'length' ? 'truncated' : 'reply', detail };
      default:
        return { kind: 'fatal', detail };
    }
  }
  return { kind: 'fatal', detail };
}
