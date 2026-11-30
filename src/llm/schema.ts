/**
 * Hand-rolled JSON-schema subset: just what the strict json_schema prompts use.
 * Supported keywords: type (single or union), description, properties, required,
 * additionalProperties: false, items, enum.
 */

export type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';

export interface JsonSchema {
  type: JsonType | JsonType[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: false;
  items?: JsonSchema;
  enum?: string[];
}

const MAX_ISSUES = 50;
const MAX_DEPTH = 10;

function typeMatches(t: JsonType, value: unknown): boolean {
  switch (t) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function walk(schema: JsonSchema, value: unknown, path: string, issues: string[]): void {
  if (issues.length >= MAX_ISSUES) return;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some((t) => typeMatches(t, value))) {
    issues.push(`${path}: expected ${types.join(' | ')}, got ${describeValue(value)}`);
    return;
  }
  if (schema.enum && typeof value === 'string' && !schema.enum.includes(value)) {
    issues.push(`${path}: expected one of ${schema.enum.join(', ')}`);
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length && issues.length < MAX_ISSUES; i++) {
      walk(schema.items, value[i], `${path}[${i}]`, issues);
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        if (issues.length < MAX_ISSUES) issues.push(`${path}.${key}: missing required property`);
      }
    }
    for (const key of Object.keys(obj)) {
      if (issues.length >= MAX_ISSUES) return;
      const sub = props[key];
      if (sub) walk(sub, obj[key], `${path}.${key}`, issues);
      else if (schema.additionalProperties === false) issues.push(`${path}.${key}: unexpected property`);
    }
  }
}

/** Returns a list of issues; an empty list means valid. Paths look like '$.decisions[2].text'. */
export function validateJson(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const issues: string[] = [];
  walk(schema, value, path, issues);
  return issues;
}

const ALLOWED_KEYS = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum']);
const VALID_TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

function strictIssues(schema: JsonSchema, path: string, depth: number, isRoot: boolean, out: string[]): void {
  if (depth > MAX_DEPTH) out.push(`${path}: nesting deeper than ${MAX_DEPTH}`);
  const raw = schema as unknown as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) out.push(`${path}: unsupported keyword '${key}'`);
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length === 0 || types.some((t) => !VALID_TYPES.has(t))) out.push(`${path}: invalid type`);
  if (isRoot && !(types.length === 1 && types[0] === 'object')) out.push(`${path}: root must be a plain object type`);
  if (schema.enum && types.includes('null')) out.push(`${path}: enum is only allowed on non-nullable fields`);
  if (types.includes('object')) {
    const props = schema.properties;
    if (!props) {
      out.push(`${path}: object without properties`);
    } else {
      if (schema.additionalProperties !== false) out.push(`${path}: additionalProperties must be false`);
      const required = schema.required ?? [];
      for (const key of Object.keys(props)) {
        if (!required.includes(key)) out.push(`${path}: property '${key}' missing from required`);
      }
      for (const key of required) {
        if (!(key in props)) out.push(`${path}: required key '${key}' is not in properties`);
      }
      for (const [key, sub] of Object.entries(props)) strictIssues(sub, `${path}.${key}`, depth + 1, false, out);
    }
  }
  if (types.includes('array')) {
    if (!schema.items) out.push(`${path}: array without items`);
    else strictIssues(schema.items, `${path}[]`, depth + 1, false, out);
  }
}

/** Throws an Error listing every strict-mode violation (a schema bug, not a model bug). */
export function assertStrictSchema(schema: JsonSchema, path = '$'): void {
  const out: string[] = [];
  strictIssues(schema, path, 1, true, out);
  if (out.length > 0) throw new Error(`Schema violates strict mode:\n${out.map((s) => `- ${s}`).join('\n')}`);
}
