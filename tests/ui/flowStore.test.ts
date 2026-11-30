import { describe, expect, it } from 'vitest';
import { FlowStore, type FlowOps } from '../../src/ui/logic/flowStore';
import type { Advice, AnalysisEntry, AskResult } from '../../src/vault';

const PATH = 'R2P/Meetings/m.md';
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

const entry: AnalysisEntry = { id: 'an-1', origin: { kind: 'pasted', source: 'chatgpt', label: null }, question: null, date: '2026-11-30T10:00:00', model: null, text: 'x' };
const advice = (n: number): Advice => ({
  id: 'adv-1',
  revision: n,
  meetingPath: PATH,
  meetingNote: 'm',
  analysisId: 'an-1',
  project: '알파',
  model: 'm',
  createdAt: '2026-11-30T10:00:00',
  prose: 'p',
  changes: [],
  dropped: [],
  conversation: [],
});
const answer: AskResult = { question: 'q', scope: 'summary', model: 'm', answer: 'a', createdAt: '2026-11-30T10:00:00' };

function makeOps(over: Partial<FlowOps> = {}): FlowOps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    attach: async () => {
      calls.push('attach');
      return entry;
    },
    advise: async () => {
      calls.push('advise');
      return advice(0);
    },
    revise: async () => advice(1),
    apply: async (_a, ids) => {
      calls.push(`apply:${ids.join(',')}`);
      return { applied: ids, skipped: [], written: [], context: null, warnings: [] };
    },
    ask: async () => answer,
    saveAsked: async () => {
      calls.push('saveAsked');
      return entry;
    },
    loadLive: async () => null,
    now: () => 1000,
    ...over,
  };
}

describe('FlowStore advice', () => {
  it('paste -> saved event -> ready, draft cleared', async () => {
    const ops = makeOps();
    const store = new FlowStore(ops);
    const events: string[] = [];
    store.subscribe(PATH, (e) => events.push(e));
    store.setDraft(PATH, { text: '답변', question: '질문' });
    store.startPaste(PATH);
    expect(store.get(PATH).advice).toMatchObject({ phase: 'running', step: 'saving' });
    await flush();
    expect(store.get(PATH).advice.phase).toBe('ready');
    expect(store.get(PATH).draft.text).toBe('');
    expect(events).toContain('saved');
    expect(ops.calls).toEqual(['attach', 'advise']);
  });

  it('the running request survives with no subscriber and is visible afterwards', async () => {
    const d = deferred<Advice>();
    const store = new FlowStore(makeOps({ advise: () => d.promise }));
    store.setDraft(PATH, { text: '답변' });
    store.startPaste(PATH);
    await flush();
    expect(store.busy(PATH)).toBe(true);
    d.resolve(advice(0));
    await flush();
    expect(store.reviewing(PATH)).toBe(true);
  });

  it('cancel drops the late result', async () => {
    const d = deferred<Advice>();
    const store = new FlowStore(makeOps({ advise: () => d.promise }));
    store.setDraft(PATH, { text: '답변' });
    store.startPaste(PATH);
    await flush();
    store.cancelAdvice(PATH);
    expect(store.get(PATH).advice).toMatchObject({ phase: 'idle' });
    d.resolve(advice(0));
    await flush();
    expect(store.get(PATH).advice.phase).toBe('idle');
  });

  it('cancel is ignored while the answer is still being saved', async () => {
    const d = deferred<AnalysisEntry>();
    const store = new FlowStore(makeOps({ attach: () => d.promise }));
    store.setDraft(PATH, { text: '답변' });
    store.startPaste(PATH);
    store.cancelAdvice(PATH);
    expect(store.get(PATH).advice.phase).toBe('running');
    d.resolve(entry);
    await flush();
    expect(store.get(PATH).advice.phase).toBe('ready');
  });

  it('advise failure keeps the saved answer and can be retried', async () => {
    let fail = true;
    const store = new FlowStore(
      makeOps({
        advise: async () => {
          if (fail) throw new Error('boom');
          return advice(0);
        },
      }),
    );
    store.setDraft(PATH, { text: '답변' });
    store.startPaste(PATH);
    await flush();
    expect(store.get(PATH).advice).toMatchObject({ phase: 'failed', analysisId: 'an-1', action: 'advise' });
    fail = false;
    store.retry(PATH);
    await flush();
    expect(store.get(PATH).advice.phase).toBe('ready');
  });

  it('apply sends exactly the ticked ids, once', async () => {
    const ops = makeOps();
    const store = new FlowStore(ops);
    store.startAdvise(PATH, 'an-1');
    await flush();
    store.toggle(PATH, 'r0c1');
    store.toggle(PATH, 'r0c2');
    store.toggle(PATH, 'r0c1');
    store.apply(PATH);
    store.apply(PATH);
    await flush();
    expect(ops.calls.filter((c) => c.startsWith('apply'))).toEqual(['apply:r0c2']);
    const s = store.get(PATH).advice;
    expect(s.phase === 'ready' && s.result?.applied).toEqual(['r0c2']);
    store.toggle(PATH, 'r0c3');
    expect(s.phase === 'ready' && s.checked.has('r0c3')).toBe(false);
  });

  it('a failed revise keeps the previous advice', async () => {
    const store = new FlowStore(
      makeOps({
        revise: async () => {
          throw new Error('x');
        },
      }),
    );
    store.startAdvise(PATH, 'an-1');
    await flush();
    store.revise(PATH, '다시');
    await flush();
    const s = store.get(PATH).advice;
    expect(s.phase === 'ready' && s.advice.revision).toBe(0);
    expect(s.phase === 'ready' && s.notice).toMatch(/다시 분석하지 못했습니다/);
  });
});

describe('FlowStore ask', () => {
  it('ask -> saved -> idle with an asked event', async () => {
    const ops = makeOps();
    const store = new FlowStore(ops);
    const events: string[] = [];
    store.subscribe(PATH, (e) => events.push(e));
    store.startAsk(PATH, '  질문  ', 'summary');
    expect(store.get(PATH).ask).toMatchObject({ phase: 'running', question: '질문' });
    await flush();
    expect(store.get(PATH).ask.phase).toBe('idle');
    expect(events).toContain('asked');
    expect(ops.calls).toEqual(['saveAsked']);
  });

  it('ask failure restores the question; cancel restores it too', async () => {
    const store = new FlowStore(
      makeOps({
        ask: async () => {
          throw new Error('net');
        },
      }),
    );
    store.startAsk(PATH, '질문', 'summary');
    await flush();
    expect(store.get(PATH).ask).toMatchObject({ phase: 'failed', saveFailed: false });
    expect(store.get(PATH).askDraft.text).toBe('질문');

    const d = deferred<AskResult>();
    const s2 = new FlowStore(makeOps({ ask: () => d.promise }));
    s2.startAsk(PATH, '질문2', 'transcript');
    s2.cancelAsk(PATH);
    expect(s2.get(PATH).askDraft.text).toBe('질문2');
    d.resolve(answer);
    await flush();
    expect(s2.get(PATH).ask.phase).toBe('idle');
  });

  it('a save failure keeps the answer and can be retried', async () => {
    let fail = true;
    const store = new FlowStore(
      makeOps({
        saveAsked: async () => {
          if (fail) throw new Error('disk');
          return entry;
        },
      }),
    );
    store.startAsk(PATH, 'q', 'summary');
    await flush();
    expect(store.get(PATH).ask).toMatchObject({ phase: 'failed', saveFailed: true, answer });
    fail = false;
    store.retrySaveAnswer(PATH);
    await flush();
    expect(store.get(PATH).ask.phase).toBe('idle');
  });
});
