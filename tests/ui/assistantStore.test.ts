import { describe, expect, it } from 'vitest';
import { applyAssistantActions, STALE_MESSAGE } from '../../src/assistant/apply';
import type { AssistantApplyResult } from '../../src/assistant/apply';
import type { AssistantProposal } from '../../src/assistant/propose';
import { InvalidInputError } from '../../src/vault';
import { AssistantStore, GLOBAL_KEY, meetingKey, type AssistantOps } from '../../src/ui/logic/assistantStore';
import { proposeWith, raw, seed } from '../assistant/helpers';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const never = async (): Promise<never> => {
  throw new Error('unexpected');
};

async function proposal(instruction = '제목을 새 제목으로 바꿔줘') {
  const s = await seed();
  const p = await proposeWith(s.deps, s.meetingPath, instruction, [raw('title_set', { text: '새 제목' }), raw('unsupported', { text: '삭제' })]);
  return { s, p };
}

describe('AssistantStore', () => {
  it('idle -> running -> ready with the default checks; send while running is ignored', async () => {
    const { s, p } = await proposal();
    const d = deferred<AssistantProposal>();
    let calls = 0;
    const store = new AssistantStore({
      propose: () => {
        calls++;
        return d.promise;
      },
      apply: never,
      now: () => 1,
    });
    const key = meetingKey(s.meetingPath);
    store.setDraft(key, '제목을 새 제목으로 바꿔줘');
    store.send(key);
    store.send(key);
    expect(calls).toBe(1);
    expect(store.get(key).phase).toBe('running');
    d.resolve(p);
    await tick();
    const slot = store.get(key);
    expect(slot.phase).toBe('ready');
    if (slot.phase !== 'ready') return;
    expect([...slot.checked]).toEqual(p.result.actions.filter((a) => a.defaultOn).map((a) => a.action.id));
    expect(slot.draft).toBe('');
    expect(store.history(key)).toHaveLength(1);
  });

  it('cancel discards a late result; a failure goes back to idle with the draft and a message', async () => {
    const { s, p } = await proposal();
    const d = deferred<AssistantProposal>();
    const store = new AssistantStore({ propose: () => d.promise, apply: never, now: () => 1 });
    const key = meetingKey(s.meetingPath);
    store.setDraft(key, '바꿔줘');
    store.send(key);
    store.cancel(key);
    d.resolve(p);
    await tick();
    expect(store.get(key)).toMatchObject({ phase: 'idle', draft: '바꿔줘' });

    const f = deferred<AssistantProposal>();
    const store2 = new AssistantStore({ propose: () => f.promise, apply: never, now: () => 1 });
    store2.setDraft(key, '다시');
    store2.send(key);
    f.reject(new InvalidInputError('무엇을 할지 적어 주세요.'));
    await tick();
    const slot = store2.get(key);
    expect(slot.phase).toBe('idle');
    if (slot.phase === 'idle') {
      expect(slot.draft).toBe('다시');
      expect(slot.error).toContain('무엇을 할지');
    }
  });

  it('keeps the last two turns, and fills the applied labels on done', async () => {
    const { s, p } = await proposal();
    const store = new AssistantStore({
      propose: async () => p,
      apply: (pp, ids) => applyAssistantActions(s.deps, pp, ids),
      now: () => 1,
    });
    const key = meetingKey(s.meetingPath);
    for (let i = 0; i < 3; i++) {
      store.setDraft(key, `요청 ${i}`);
      store.send(key);
      await tick();
    }
    expect(store.history(key).map((t) => t.instruction)).toEqual(['요청 1', '요청 2']);
    store.apply(key);
    await tick();
    await tick();
    expect(store.get(key).phase).toBe('done');
    const last = store.history(key).at(-1)!;
    expect(last.applied).toHaveLength(1);
    expect(last.applied[0].startsWith('제목 바꾸기: ')).toBe(true);
  });

  it('a stale apply goes back to ready and emits an error', async () => {
    const { s, p } = await proposal();
    const ops: AssistantOps = {
      propose: async () => p,
      apply: async () => {
        throw new InvalidInputError(STALE_MESSAGE);
      },
      now: () => 1,
    };
    const store = new AssistantStore(ops);
    const key = meetingKey(s.meetingPath);
    const events: string[] = [];
    store.subscribe(key, (e) => events.push(e));
    store.setDraft(key, '바꿔줘');
    store.send(key);
    await tick();
    store.apply(key);
    await tick();
    expect(store.get(key).phase).toBe('ready');
    expect(events).toContain('error');
    expect(store.lastError.get(key)).toBe(STALE_MESSAGE);
  });

  it('unsupported is never sent to apply, even when ticked', async () => {
    const { s, p } = await proposal();
    let sent: string[] = [];
    const store = new AssistantStore({
      propose: async () => p,
      apply: async (_p, ids) => {
        sent = ids;
        return { outcomes: [], written: [], warnings: [], undo: null, meetingPath: s.meetingPath, glossaryChanged: [] } satisfies AssistantApplyResult;
      },
      now: () => 1,
    });
    const key = meetingKey(s.meetingPath);
    store.setDraft(key, '바꿔줘');
    store.send(key);
    await tick();
    store.toggle(key, 'x2', true);
    store.apply(key);
    await tick();
    expect(sent).toEqual(['x1']);
  });

  it('reset clears; rekey moves the slot and the memory; the global key is separate', async () => {
    const { s, p } = await proposal();
    const store = new AssistantStore({ propose: async () => p, apply: never, now: () => 1 });
    const key = meetingKey(s.meetingPath);
    store.setDraft(key, '바꿔줘');
    store.send(key);
    await tick();
    const to = meetingKey('R2P/Projects/베타/새 경로.md');
    store.rekey(key, to);
    expect(store.get(to).phase).toBe('ready');
    expect(store.history(to)).toHaveLength(1);
    expect(store.history(key)).toHaveLength(0);
    expect(store.resolve(key)).toBe(to);
    store.reset(to);
    expect(store.get(to).phase).toBe('idle');
    expect(store.history(to)).toHaveLength(0);
    expect(store.get(GLOBAL_KEY).phase).toBe('idle');
  });
});
