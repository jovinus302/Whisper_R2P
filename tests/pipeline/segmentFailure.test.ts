import { describe, expect, it } from 'vitest';
import { GatewayError, type GatewayErrorKind } from '../../src/gateway/errors';
import { classifySegmentFailure } from '../../src/pipeline/segmentFailure';
import { SegmentReplyError } from '../../src/transcript/replyError';

const kindOf = (e: unknown) => classifySegmentFailure(e).kind;

describe('classifySegmentFailure', () => {
  it('maps a refused size to size', () => {
    expect(kindOf(new GatewayError('too_large', { status: 413, detail: 'request_too_large' }))).toBe('size');
  });

  it('maps a bad_request about the audio or its length to size, any other bad_request to fatal', () => {
    for (const detail of ['audio too long', 'Audio duration exceeds limit', 'context_length_exceeded', 'token limit reached', 'maximum number of tokens', 'payload too large']) {
      expect(kindOf(new GatewayError('bad_request', { status: 400, detail }))).toBe('size');
    }
    // a complaint about the format or a value is not fixed by a smaller input, even when it mentions audio or a limit
    for (const detail of ['invalid input_audio payload', 'Invalid value: audio format mp3', 'unsupported audio format, maximum is wav', 'audio is not valid']) {
      expect(kindOf(new GatewayError('bad_request', { status: 400, detail })), detail).toBe('fatal');
    }
    expect(kindOf(new GatewayError('bad_request', { status: 400, detail: 'unknown parameter foo' }))).toBe('fatal');
    expect(kindOf(new GatewayError('bad_request', { status: 400 }))).toBe('fatal');
  });

  it('maps timeouts', () => {
    expect(kindOf(new GatewayError('timeout'))).toBe('timeout');
  });

  it('maps a reply cut at the token limit to truncated and other invalid responses to reply', () => {
    expect(kindOf(new GatewayError('invalid_response', { detail: 'length', retryable: false }))).toBe('truncated');
    expect(kindOf(new GatewayError('invalid_response', { detail: 'body is not JSON' }))).toBe('reply');
    expect(kindOf(new GatewayError('invalid_response', { detail: 'empty completion' }))).toBe('reply');
  });

  it('maps the unusable-reply error of the transcriber to reply', () => {
    expect(kindOf(new SegmentReplyError('전사 응답 형식 오류 (segment 1): 죄송합니다'))).toBe('reply');
  });

  it('everything else is fatal', () => {
    const kinds: GatewayErrorKind[] = ['auth', 'budget', 'model_not_allowed', 'rate_limited', 'network', 'server'];
    for (const k of kinds) expect(kindOf(new GatewayError(k))).toBe('fatal');
    expect(kindOf(new Error('boom'))).toBe('fatal');
    expect(kindOf('weird')).toBe('fatal');
    expect(classifySegmentFailure(new Error('boom')).detail).toBe('boom');
  });
});
