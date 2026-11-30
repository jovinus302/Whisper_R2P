import { describe, expect, it } from 'vitest';
import { AudioFormatError } from '../../src/audio';
import { GatewayError, type GatewayErrorKind } from '../../src/gateway';
import { friendlyError, friendlySegmentError } from '../../src/ui/logic/errors';
import { InvalidInputError, LlmCallError, LlmOutputError, VaultWriteError } from '../../src/vault';

const KINDS: Record<GatewayErrorKind, { message: string; action: string }> = {
  auth: { message: 'API 키가 올바르지 않거나 권한이 없습니다.', action: 'open-settings' },
  model_not_allowed: { message: '설정한 모델을 이 서버에서 쓸 수 없습니다.', action: 'open-settings' },
  bad_request: { message: '서버가 요청을 거절했습니다.', action: 'open-settings' },
  too_large: { message: '녹음 구간이 너무 커서 보낼 수 없습니다.', action: 'open-settings' },
  budget: { message: '사용 한도를 초과했습니다.', action: 'none' },
  rate_limited: { message: '요청이 너무 많아 서버가 잠시 막았습니다.', action: 'retry' },
  timeout: { message: '서버 응답이 너무 늦습니다.', action: 'retry' },
  network: { message: '서버에 연결하지 못했습니다.', action: 'retry' },
  server: { message: '서버에 일시적인 오류가 있습니다.', action: 'retry' },
  invalid_response: { message: '서버 응답을 해석하지 못했습니다.', action: 'retry' },
};

describe('friendlyError', () => {
  for (const [kind, row] of Object.entries(KINDS)) {
    it(`maps gateway ${kind}`, () => {
      const f = friendlyError(new GatewayError(kind as GatewayErrorKind, { status: 400 }));
      expect(f.message).toBe(row.message);
      expect(f.action).toBe(row.action);
      expect(f.detail).not.toBe('');
    });
  }

  it('walks the cause chain', () => {
    const f = friendlyError(new LlmCallError('summarize', 'x', new GatewayError('auth')));
    expect(f.message).toBe(KINDS.auth.message);
    expect(f.detail).toContain(' <- ');
  });

  it('maps audio, output and write errors', () => {
    expect(friendlyError(new AudioFormatError('지원하지 않는 파일입니다.')).action).toBe('pick-file');
    expect(friendlyError(new LlmOutputError('summarize', ['bad'], 'raw')).action).toBe('retry');
    expect(friendlyError(new VaultWriteError('a.md', [], new Error('disk'))).message).toBe('볼트에 저장하지 못했습니다.');
  });

  it('keeps the Korean message of invalid input', () => {
    const f = friendlyError(new InvalidInputError('전사문이 비어 있습니다.'));
    expect(f.message).toBe('전사문이 비어 있습니다.');
    expect(f.next).toBe('');
  });

  it('LlmCallError without a gateway cause', () => {
    const f = friendlyError(new LlmCallError('summarize', 'x'));
    expect(f.message).toBe('AI 서버 호출에 실패했습니다.');
    expect(f.action).toBe('retry');
  });

  it('treats a fetch TypeError as a network error', () => {
    expect(friendlyError(new TypeError('Failed to fetch')).message).toBe(KINDS.network.message);
  });

  it('falls back to a generic row with the raw message as detail', () => {
    const f = friendlyError(new Error('boom'));
    expect(f.message).toBe('예상하지 못한 오류가 발생했습니다.');
    expect(f.detail).toBe('boom');
    expect(friendlyError('plain string').detail).toBe('plain string');
  });
});

describe('friendlySegmentError', () => {
  it('maps stored gateway strings', () => {
    expect(friendlySegmentError('Gateway timeout').message).toBe(KINDS.timeout.message);
    const f = friendlySegmentError('Gateway auth (HTTP 401): x');
    expect(f.message).toBe(KINDS.auth.message);
    expect(f.detail).toBe('Gateway auth (HTTP 401): x');
  });

  it('uses the generic row for unknown input', () => {
    expect(friendlySegmentError('Gateway weird').message).toBe('예상하지 못한 오류가 발생했습니다.');
    expect(friendlySegmentError('something').detail).toBe('something');
  });
});
