import { JobStore, type JobFileIO } from '../../src/jobs/store';
import type { AppDeps } from '../../src/app';
import { DEFAULT_SETTINGS, type ChatRequest, type ChatResult, type LlmClient, type R2PSettings } from '../../src/types';
import { FakeVault } from '../vault/fakeVault';
import { jsonResult, textResult } from '../llm/fakeLlm';
import { rawMinutesJson, rawSummaryJson } from '../llm/fixtures';

export class FakeIO implements JobFileIO {
  files = new Map<string, string>();
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    this.files.set(p, c);
  }
  async rename(from: string, to: string) {
    const c = this.files.get(from);
    if (c === undefined) throw new Error('missing');
    this.files.delete(from);
    this.files.set(to, c);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async list(folder: string) {
    return [...this.files.keys()].filter((k) => k.startsWith(folder + '/'));
  }
  async mkdirp() {}
}

export const NOW = new Date(2026, 10, 30, 14, 30, 0);

export function hasAudio(req: ChatRequest): boolean {
  return req.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'audio'));
}

export function promptText(req: ChatRequest): string {
  return req.messages
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n')))
    .join('\n');
}

export const emptyAdvice = { advice: '조언 본문입니다.', changes: [] as unknown[] };

export function adviceChange(over: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'keep_as_analysis',
    rationale: '근거',
    evidence: [],
    text: null,
    task: null,
    owner: null,
    owner_inferred: null,
    due: null,
    action_id: null,
    new_state: null,
    corrections: null,
    ...over,
  };
}

export interface FakeBehavior {
  /** Reply for an audio request; `n` is the 0-based count of transcription calls so far. */
  transcribe?: (req: ChatRequest, n: number) => ChatResult | Error;
  summary?: () => unknown | Error;
  minutes?: () => unknown | Error;
  contextUpdate?: () => unknown | Error;
  classify?: () => unknown | Error;
  advice?: (req: ChatRequest, n: number) => unknown | Error;
  ask?: () => string | Error;
}

/** Routes requests by kind (audio / schema name) like the real endpoint would. Counts calls per kind. */
export function routingLlm(b: FakeBehavior = {}) {
  const calls: ChatRequest[] = [];
  const count = { transcribe: 0, summary: 0, minutes: 0, contextUpdate: 0, classify: 0, advice: 0, ask: 0 };
  const llm: LlmClient = {
    async chat(req) {
      calls.push(req);
      if (hasAudio(req)) {
        const n = count.transcribe++;
        const r = b.transcribe
          ? b.transcribe(req, n)
          : { text: '[00:03] 화자1: 알파 일정부터 확인하겠습니다 충분히 길게\n[00:09] 화자2: 베타 출시는 1월로 가야 합니다\n===ROSTER===\n화자1 — 진행자\n화자2 — 참석자' };
        if (r instanceof Error) throw r;
        return r;
      }
      const pick = <T>(kind: keyof typeof count, fn: (() => T | Error) | undefined, dflt: T): ChatResult => {
        count[kind]++;
        const v = fn ? fn() : dflt;
        if (v instanceof Error) throw v;
        return jsonResult(v);
      };
      switch (req.jsonSchema?.name) {
        case 'meeting_summary':
          return pick('summary', b.summary, rawSummaryJson());
        case 'meeting_minutes':
          return pick('minutes', b.minutes, rawMinutesJson());
        case 'context_update':
          return pick('contextUpdate', b.contextUpdate, { resolved: [], updated: [], new_state: '알파는 베타 연동 대기 중' });
        case 'project_choice':
          return pick('classify', b.classify, { project: '알파', is_new: false, confidence: 'high', reason: '테스트' });
        case 'advice': {
          const n = count.advice;
          count.advice++;
          const v = b.advice ? b.advice(req, n) : emptyAdvice;
          if (v instanceof Error) throw v;
          return jsonResult(v);
        }
        default: {
          count.ask++;
          const a = b.ask ? b.ask() : '질문에 대한 답변입니다.';
          if (a instanceof Error) throw a;
          return textResult(a);
        }
      }
    },
  };
  return { llm, calls, count };
}

export function makeDeps(
  llm: LlmClient,
  over: Partial<R2PSettings> = {},
  vault: FakeVault = new FakeVault(),
): { deps: AppDeps; vault: FakeVault; io: FakeIO; persisted: { n: number } } {
  const io = new FakeIO();
  const persisted = { n: 0 };
  // the review stage is off unless a test asks for it (it adds a model call to every processed meeting)
  const settings: R2PSettings = { ...structuredClone(DEFAULT_SETTINGS), reviewIntel: { enabled: false, myProjects: [] }, ...over };
  const deps: AppDeps = {
    vault,
    llm,
    transcribeLlm: llm,
    jobs: new JobStore(io, 'plugin', () => NOW.getTime()),
    settings,
    now: () => NOW,
    persistSettings: async () => {
      persisted.n++;
    },
  };
  return { deps, vault, io, persisted };
}

export const CLOVA_TEXT = [
  '김하늘 00:05',
  '알파 일정부터 확인하겠습니다.',
  '',
  '이바다 01:10',
  '베타 출시는 1월로 가야 합니다.',
  '',
  '김하늘 02:10',
  '그럼 그렇게 확정하죠, 이번 주 안에 일정표를 공유할게요.',
].join('\n');
