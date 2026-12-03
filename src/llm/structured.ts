import type { ChatMessage, ChatResult, LlmClient } from '../types';
import { LlmCallError, LlmOutputError } from '../vault';
import { validateJson, type JsonSchema } from './schema';

export interface StructuredRequest {
  /** 'summarize' | 'classify' | 'context-update' | 'advise' */
  stage: string;
  model: string;
  system: string;
  /** user/assistant turns after the system message */
  messages: ChatMessage[];
  schemaName: string;
  schema: JsonSchema;
  /** Schema the reply is validated against when it is looser than the one sent to the model. */
  validationSchema?: JsonSchema;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface StructuredResult<T> {
  value: T;
  /** Text of the accepted response. */
  rawText: string;
  repaired: boolean;
  /** Summed over both calls. */
  usage: { promptTokens: number; completionTokens: number } | null;
}

type Usage = { promptTokens: number; completionTokens: number } | null;

function stripFences(text: string): string {
  let t = text.trim();
  t = t.replace(/^```[A-Za-z]*[ \t]*\r?\n?/, '');
  t = t.replace(/\r?\n?```[ \t]*$/, '');
  return t.trim();
}

export function extractJsonCandidate(result: ChatResult): { ok: true; value: unknown } | { ok: false; error: string } {
  if (result.json !== undefined) return { ok: true, value: result.json };
  const text = stripFences(result.text ?? '');
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last < first) return { ok: false, error: 'no JSON object found in the reply' };
  try {
    return { ok: true, value: JSON.parse(text.slice(first, last + 1)) };
  } catch (e) {
    return { ok: false, error: `JSON parse error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function addUsage(a: Usage, b: ChatResult['usage']): Usage {
  if (!b) return a;
  if (!a) return { promptTokens: b.promptTokens, completionTokens: b.completionTokens };
  return { promptTokens: a.promptTokens + b.promptTokens, completionTokens: a.completionTokens + b.completionTokens };
}

function check(result: ChatResult, schema: JsonSchema): { ok: true; value: unknown } | { ok: false; issues: string[] } {
  const cand = extractJsonCandidate(result);
  if (!cand.ok) return { ok: false, issues: [cand.error] };
  const issues = validateJson(schema, cand.value);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: cand.value };
}

const REPAIR_HEAD = 'Your previous reply was not valid JSON for the required schema. Problems:';
const REPAIR_TAIL =
  'Return the complete corrected JSON object only, matching the schema exactly. Keep the same content; change only what is needed to fix the problems.';

export async function callStructured<T>(llm: LlmClient, req: StructuredRequest): Promise<StructuredResult<T>> {
  const base: ChatMessage[] = [{ role: 'system', content: req.system }, ...req.messages];
  const jsonSchema = { name: req.schemaName, schema: req.schema as unknown as object };
  const build = (messages: ChatMessage[]) => ({
    model: req.model,
    messages,
    jsonSchema,
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
  });

  let usage: Usage = null;

  let first: ChatResult;
  try {
    first = await llm.chat(build(base));
  } catch (e) {
    throw new LlmCallError(req.stage, `${req.stage}: LLM call failed: ${e instanceof Error ? e.message : String(e)}`, e);
  }
  usage = addUsage(usage, first.usage);
  const r1 = check(first, req.validationSchema ?? req.schema);
  if (r1.ok) return { value: r1.value as T, rawText: first.text, repaired: false, usage };

  const repairText =
    `${REPAIR_HEAD}\n${r1.issues.slice(0, 20).map((i) => `- ${i}`).join('\n')}\n${REPAIR_TAIL}`;
  const retryMessages: ChatMessage[] = [
    ...base,
    { role: 'assistant', content: (first.text ?? '').slice(0, 20000) },
    { role: 'user', content: repairText },
  ];

  let second: ChatResult;
  try {
    second = await llm.chat(build(retryMessages));
  } catch (e) {
    throw new LlmCallError(req.stage, `${req.stage}: LLM repair call failed: ${e instanceof Error ? e.message : String(e)}`, e);
  }
  usage = addUsage(usage, second.usage);
  const r2 = check(second, req.validationSchema ?? req.schema);
  if (r2.ok) return { value: r2.value as T, rawText: second.text, repaired: true, usage };
  throw new LlmOutputError(req.stage, r2.issues, second.text ?? '');
}
