import { describe, expect, it } from 'vitest';
import { assertStrictSchema, validateJson, type JsonSchema } from '../../src/llm/schema';
import { SUMMARY_SCHEMA } from '../../src/llm/prompts/summarize';
import { CLASSIFY_SCHEMA } from '../../src/llm/prompts/classify';
import { CONTEXT_UPDATE_SCHEMA } from '../../src/llm/prompts/contextUpdate';

const schema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'count', 'tags', 'items', 'kind', 'note'],
  properties: {
    name: { type: 'string' },
    count: { type: 'integer' },
    tags: { type: 'array', items: { type: 'string' } },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'ok'],
        properties: { text: { type: 'string' }, ok: { type: 'boolean' } },
      },
    },
    kind: { type: 'string', enum: ['a', 'b'] },
    note: { type: ['string', 'null'] },
  },
};

const good = { name: '알파', count: 2, tags: ['x'], items: [{ text: 't', ok: true }], kind: 'a', note: null };

describe('validateJson', () => {
  it('accepts a valid value', () => {
    expect(validateJson(schema, good)).toEqual([]);
  });
  it('reports type mismatches with json paths', () => {
    const issues = validateJson(schema, { ...good, items: [{ text: 't', ok: true }, { text: 5, ok: true }] });
    expect(issues).toEqual(['$.items[1].text: expected string, got number']);
  });
  it('treats integer strictly and null unions', () => {
    expect(validateJson(schema, { ...good, count: 1.5 })).toHaveLength(1);
    expect(validateJson(schema, { ...good, note: '메모' })).toEqual([]);
    expect(validateJson(schema, { ...good, name: null })).toHaveLength(1);
  });
  it('reports enum, missing required and extra keys', () => {
    expect(validateJson(schema, { ...good, kind: 'c' })[0]).toContain('$.kind');
    const { note: _n, ...missing } = good;
    expect(validateJson(schema, missing)).toEqual(['$.note: missing required property']);
    expect(validateJson(schema, { ...good, extra: 1 })).toEqual(['$.extra: unexpected property']);
  });
  it('rejects non-objects and arrays where objects are expected', () => {
    expect(validateJson(schema, [])).toHaveLength(1);
    expect(validateJson(schema, null)).toHaveLength(1);
  });
  it('caps issues at 50', () => {
    const s: JsonSchema = { type: 'array', items: { type: 'string' } };
    expect(validateJson(s, Array.from({ length: 200 }, () => 1)).length).toBe(50);
  });
});

describe('assertStrictSchema', () => {
  it('passes for the three real schemas', () => {
    expect(() => assertStrictSchema(SUMMARY_SCHEMA)).not.toThrow();
    expect(() => assertStrictSchema(CLASSIFY_SCHEMA)).not.toThrow();
    expect(() => assertStrictSchema(CONTEXT_UPDATE_SCHEMA)).not.toThrow();
  });
  it('fails when a required key is missing', () => {
    const bad: JsonSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['a'],
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    };
    expect(() => assertStrictSchema(bad)).toThrow(/'b' missing from required/);
  });
  it('fails on unsupported keywords and missing additionalProperties', () => {
    const bad = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'array', items: { type: 'string' }, minItems: 1 } },
    } as unknown as JsonSchema;
    expect(() => assertStrictSchema(bad)).toThrow(/minItems/);
    expect(() => assertStrictSchema(bad)).toThrow(/additionalProperties/);
  });
  it('fails for enum on a nullable field and for non-object roots', () => {
    const nullableEnum: JsonSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['a'],
      properties: { a: { type: ['string', 'null'], enum: ['x'] } },
    };
    expect(() => assertStrictSchema(nullableEnum)).toThrow(/enum/);
    expect(() => assertStrictSchema({ type: 'array', items: { type: 'string' } })).toThrow(/root/);
  });
});
