import { describe, expect, it } from 'vitest';
import { ASSISTANT_ACTION_TYPES, ASSISTANT_SCHEMA, GLOBAL_ACTION_TYPES } from '../../src/assistant/actions';
import { assertStrictSchema, validateJson } from '../../src/llm/schema';

const sample = {
  reply: '요약을 줄이겠습니다.',
  actions: [
    { type: 'summary_edit', ref: 'S1', text: '새 줄', owner: null, due: null, wrong: null, right: null, category: null, project: null, why: '짧게' },
  ],
};

describe('assistant schema', () => {
  it('is a strict-compatible schema', () => {
    expect(() => assertStrictSchema(ASSISTANT_SCHEMA)).not.toThrow();
  });
  it('accepts a full sample', () => {
    expect(validateJson(ASSISTANT_SCHEMA, sample)).toEqual([]);
  });
  it('rejects a missing why, an extra property and an unknown type', () => {
    const noWhy = { reply: 'x', actions: [{ ...sample.actions[0], why: undefined }] };
    delete (noWhy.actions[0] as Record<string, unknown>).why;
    expect(validateJson(ASSISTANT_SCHEMA, noWhy).length).toBeGreaterThan(0);
    expect(validateJson(ASSISTANT_SCHEMA, { reply: 'x', actions: [{ ...sample.actions[0], extra: 1 }] }).length).toBeGreaterThan(0);
    expect(validateJson(ASSISTANT_SCHEMA, { reply: 'x', actions: [{ ...sample.actions[0], type: 'delete_meeting' }] }).length).toBeGreaterThan(0);
  });
  it('has no delete action and the global set is a subset', () => {
    for (const t of GLOBAL_ACTION_TYPES) expect(ASSISTANT_ACTION_TYPES).toContain(t);
    expect(ASSISTANT_ACTION_TYPES.some((t) => /delete|trash/.test(t))).toBe(false);
  });
});
