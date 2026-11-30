import { describe, expect, it } from 'vitest';
import { SegmentReplyError, transcribeSegment, transcriptionBudget } from '../../src/transcript';
import type { AudioSegment, ChatRequest, ChatResult, LlmClient } from '../../src/types';

const segment = (lenSec: number, lead = 0): AudioSegment => ({
  plan: { index: 2, startSec: 100, endSec: 100 + lenSec, leadOverlapSec: lead, firstFrame: 0, lastFrame: 0 },
  bytes: new Uint8Array([1, 2, 3]),
  mime: 'audio/aac',
  fileName: 's.aac',
});
const fake = (res: ChatResult) => {
  const reqs: ChatRequest[] = [];
  const llm: LlmClient = {
    async chat(req) {
      reqs.push(req);
      return res;
    },
  };
  return { llm, reqs };
};

describe('transcriptionBudget', () => {
  it('derives the token limit and the timeout from the clip length', () => {
    expect(transcriptionBudget(300)).toEqual({ maxTokens: 16192, timeoutMs: 240_000 });
    expect(transcriptionBudget(900)).toEqual({ maxTokens: 32192, timeoutMs: 480_000 });
    expect(transcriptionBudget(1800)).toEqual({ maxTokens: 56192, timeoutMs: 840_000 });
  });

  it('always yields whole milliseconds (AbortSignal.timeout rejects fractions)', () => {
    for (const sec of [0, 0.5, 173.01, 600.123, 899.9999, 1234.5678, 5000.0001]) {
      const b = transcriptionBudget(sec);
      expect(Number.isInteger(b.timeoutMs), `timeout for ${sec}s`).toBe(true);
      expect(Number.isInteger(b.maxTokens), `tokens for ${sec}s`).toBe(true);
      expect(() => AbortSignal.timeout(b.timeoutMs)).not.toThrow();
    }
  });

  it('is bounded: 3 minutes to 15 minutes, at most 65536 tokens', () => {
    expect(transcriptionBudget(10).timeoutMs).toBe(180_000);
    expect(transcriptionBudget(0).maxTokens).toBe(8192);
    expect(transcriptionBudget(100_000)).toEqual({ maxTokens: 65536, timeoutMs: 900_000 });
  });
});

describe('transcribeSegment request options', () => {
  const reply = '[00:00] 화자1: 안녕하세요\n===ROSTER===\n화자1 — 진행자';

  it('uses the budget of the clip (segment plus lead), two attempts at most, and allows an empty reply', async () => {
    const { llm, reqs } = fake({ text: reply, finishReason: 'stop' });
    const r = await transcribeSegment(llm, segment(892, 8), { model: 'm', language: 'ko' });
    expect(reqs[0].maxTokens).toBe(transcriptionBudget(900).maxTokens);
    expect(reqs[0].timeoutMs).toBe(transcriptionBudget(900).timeoutMs);
    expect(reqs[0].maxTimeoutAttempts).toBe(2);
    expect(reqs[0].allowEmpty).toBe(true);
    expect(r.finishReason).toBe('stop');
  });

  it('explicit hints win over the derived values', async () => {
    const { llm, reqs } = fake({ text: reply });
    const r = await transcribeSegment(llm, segment(300), { model: 'm', language: 'ko', maxTokens: 999, timeoutMs: 5000 });
    expect(reqs[0].maxTokens).toBe(999);
    expect(reqs[0].timeoutMs).toBe(5000);
    expect('finishReason' in r).toBe(false);
  });

  it('an empty reply with a normal finish reason is no speech (zero utterances)', async () => {
    const { llm } = fake({ text: '', finishReason: 'stop' });
    const r = await transcribeSegment(llm, segment(300), { model: 'm', language: 'ko' });
    expect(r.utterances).toEqual([]);
    expect(r.rawText).toBe('');
    expect(r.finishReason).toBe('stop');
  });

  it('a prose reply throws the typed reply error', async () => {
    const { llm } = fake({ text: '죄송합니다. 처리할 수 없습니다.' });
    const e = await transcribeSegment(llm, segment(300), { model: 'm', language: 'ko' }).catch((x) => x);
    expect(e).toBeInstanceOf(SegmentReplyError);
    expect(e.code).toBe('reply_unusable');
    expect(e.message).toContain('전사 응답 형식 오류 (segment 2)');
  });
});
