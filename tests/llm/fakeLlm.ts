import type { ChatRequest, ChatResult, LlmClient } from '../../src/types';

export type FakeResponse = ChatResult | Error | ((req: ChatRequest) => ChatResult | Promise<ChatResult>);

/** Queue-based fake: each chat() call consumes the next response; records every request. */
export class FakeLlm implements LlmClient {
  calls: ChatRequest[] = [];
  private queue: FakeResponse[];
  constructor(responses: FakeResponse[] = []) {
    this.queue = [...responses];
  }
  push(...r: FakeResponse[]): void {
    this.queue.push(...r);
  }
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.calls.push(req);
    const r = this.queue.shift();
    if (r === undefined) throw new Error('FakeLlm: no response queued');
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(req) : r;
  }
}

/** Structured response as the strict json_schema path returns it. */
export const jsonResult = (value: unknown): ChatResult => ({ text: JSON.stringify(value), json: value });
/** Fallback path: json_object mode with no parsed json, optionally fenced. */
export const textResult = (text: string): ChatResult => ({ text });
