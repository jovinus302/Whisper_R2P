import { describe, expect, it } from 'vitest';
import { callStructured, extractJsonCandidate, type StructuredRequest } from '../../src/llm/structured';
import type { JsonSchema } from '../../src/llm/schema';
import { LlmCallError, LlmOutputError } from '../../src/vault';
import { FakeLlm, jsonResult, textResult } from './fakeLlm';

const schema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['a', 'b'],
  properties: { a: { type: 'string' }, b: { type: 'integer' } },
};

const req: StructuredRequest = {
  stage: 'test',
  model: 'm-1',
  system: 'SYS',
  messages: [{ role: 'user', content: 'hello' }],
  schemaName: 'thing',
  schema,
  maxTokens: 100,
  timeoutMs: 5000,
};

describe('extractJsonCandidate', () => {
  it('prefers parsed json', () => {
    expect(extractJsonCandidate({ text: 'ignored', json: { a: 1 } })).toEqual({ ok: true, value: { a: 1 } });
  });
  it('strips fences and surrounding prose', () => {
    const r = extractJsonCandidate({ text: '```json\n{"a":"x","b":1}\n```' });
    expect(r).toEqual({ ok: true, value: { a: 'x', b: 1 } });
    const r2 = extractJsonCandidate({ text: '결과: {"a":"x","b":1} 끝' });
    expect(r2.ok).toBe(true);
  });
  it('reports errors', () => {
    expect(extractJsonCandidate({ text: 'nothing' }).ok).toBe(false);
    expect(extractJsonCandidate({ text: '{"a": }' }).ok).toBe(false);
  });
});

describe('callStructured', () => {
  it('accepts valid json on the first call', async () => {
    const llm = new FakeLlm([{ ...jsonResult({ a: 'x', b: 1 }), usage: { promptTokens: 10, completionTokens: 5 } }]);
    const r = await callStructured<{ a: string; b: number }>(llm, req);
    expect(r.value).toEqual({ a: 'x', b: 1 });
    expect(r.repaired).toBe(false);
    expect(r.usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    expect(llm.calls).toHaveLength(1);
    const c = llm.calls[0];
    expect(c.model).toBe('m-1');
    expect(c.jsonSchema?.name).toBe('thing');
    expect(c.messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(c.messages[1]).toEqual({ role: 'user', content: 'hello' });
    expect('temperature' in c).toBe(false);
    expect(c.maxTokens).toBe(100);
    expect(c.timeoutMs).toBe(5000);
  });

  it('parses fenced text when json is absent', async () => {
    const llm = new FakeLlm([textResult('```json\n{"a":"x","b":2}\n```')]);
    const r = await callStructured<{ a: string; b: number }>(llm, req);
    expect(r.value.b).toBe(2);
    expect(r.repaired).toBe(false);
  });

  it('repairs once: second request carries the assistant turn and the issue list; usage summed', async () => {
    const llm = new FakeLlm([
      { ...jsonResult({ a: 'x', b: 'oops' }), usage: { promptTokens: 10, completionTokens: 5 } },
      { ...jsonResult({ a: 'x', b: 3 }), usage: { promptTokens: 20, completionTokens: 7 } },
    ]);
    const r = await callStructured<{ a: string; b: number }>(llm, req);
    expect(r.repaired).toBe(true);
    expect(r.value.b).toBe(3);
    expect(r.usage).toEqual({ promptTokens: 30, completionTokens: 12 });
    expect(llm.calls).toHaveLength(2);
    const msgs = llm.calls[1].messages;
    expect(msgs).toHaveLength(4);
    expect(msgs[2].role).toBe('assistant');
    expect(String(msgs[2].content)).toContain('oops');
    expect(msgs[3].role).toBe('user');
    expect(String(msgs[3].content)).toContain('- $.b: expected integer, got string');
    expect(String(msgs[3].content)).toContain('Return the complete corrected JSON object only');
  });

  it('repairs after malformed text', async () => {
    const llm = new FakeLlm([textResult('{"a": "x", "b": '), jsonResult({ a: 'x', b: 1 })]);
    const r = await callStructured(llm, req);
    expect(r.repaired).toBe(true);
  });

  it('throws LlmOutputError with issues when still invalid', async () => {
    const llm = new FakeLlm([jsonResult({ a: 1 }), jsonResult({ a: 2 })]);
    const err = await callStructured(llm, req).catch((e) => e);
    expect(err).toBeInstanceOf(LlmOutputError);
    expect((err as LlmOutputError).stage).toBe('test');
    expect((err as LlmOutputError).issues.length).toBeGreaterThan(0);
    expect(llm.calls).toHaveLength(2);
  });

  it('wraps transport failures in LlmCallError without retrying', async () => {
    const llm = new FakeLlm([new Error('boom')]);
    const err = await callStructured(llm, req).catch((e) => e);
    expect(err).toBeInstanceOf(LlmCallError);
    expect(llm.calls).toHaveLength(1);
  });

  it('wraps a failing repair call in LlmCallError', async () => {
    const llm = new FakeLlm([jsonResult({ a: 1 }), new Error('boom')]);
    const err = await callStructured(llm, req).catch((e) => e);
    expect(err).toBeInstanceOf(LlmCallError);
    expect(llm.calls).toHaveLength(2);
  });
});
