/** Minimal JSON-Schema subset validator (type, properties, required, items, enum) used for the json_object fallback. */
export function validateAgainstSchema(schema: unknown, value: unknown, path = '$'): string | null {
  if (!schema || typeof schema !== 'object') return null;
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${path}: value not in enum`;
  }
  const types = s.type === undefined ? null : Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
  if (types && !types.some((t) => matchesType(t, value))) return `${path}: expected ${types.join('|')}`;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const k of s.required as string[]) if (!(k in obj)) return `${path}: missing "${k}"`;
    }
    const props = s.properties as Record<string, unknown> | undefined;
    if (props) {
      for (const [k, sub] of Object.entries(props)) {
        if (k in obj) {
          const err = validateAgainstSchema(sub, obj[k], `${path}.${k}`);
          if (err) return err;
        }
      }
    }
  }
  if (Array.isArray(value) && s.items) {
    for (let i = 0; i < value.length; i++) {
      const err = validateAgainstSchema(s.items, value[i], `${path}[${i}]`);
      if (err) return err;
    }
  }
  return null;
}

function matchesType(t: string, v: unknown): boolean {
  switch (t) {
    case 'string':
      return typeof v === 'string';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'null':
      return v === null;
    case 'array':
      return Array.isArray(v);
    case 'object':
      return !!v && typeof v === 'object' && !Array.isArray(v);
    default:
      return true;
  }
}

/** Parses a model reply as JSON, tolerating code fences and leading/trailing prose. */
export function parseJsonLoose(text: string): unknown {
  let t = text.trim();
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) t = fence[1];
  try {
    return JSON.parse(t);
  } catch {
    const a = t.search(/[{[]/);
    const close = t[a] === '{' ? '}' : ']';
    const b = t.lastIndexOf(close);
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error('no JSON found');
  }
}
