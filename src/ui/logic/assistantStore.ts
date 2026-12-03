import type { AssistantApplyResult } from '../../assistant/apply';
import type { AssistantTurn } from '../../assistant/prompt';
import type { AssistantProposal } from '../../assistant/propose';
import { LIMITS } from '../../assistant/snapshot';
import { errorText } from '../util';
import { describeAssistantAction } from './assistantView';

/**
 * State of the "말로 시키기" conversation that must outlive the modal: the draft, a running request, the proposal under
 * review and which cards are ticked, plus the last two turns as short-term memory. Plugin-level; never persisted.
 */

export type AssistantKey = string; // 'm:' + meetingPath | 'global'
export const GLOBAL_KEY: AssistantKey = 'global';
export const meetingKey = (path: string): AssistantKey => `m:${path}`;

export type AssistantSlot =
  | { phase: 'idle'; draft: string; error: string | null }
  | { phase: 'running'; draft: string; startedAt: number; token: number }
  | { phase: 'ready'; draft: string; proposal: AssistantProposal; checked: Set<string> }
  | { phase: 'applying'; draft: string; proposal: AssistantProposal; checked: Set<string> }
  | { phase: 'done'; draft: string; proposal: AssistantProposal; checked: Set<string>; result: AssistantApplyResult };

export interface AssistantOps {
  propose(o: { meetingPath: string | null; instruction: string; history: AssistantTurn[] }): Promise<AssistantProposal>;
  apply(p: AssistantProposal, ids: string[]): Promise<AssistantApplyResult>;
  now(): number;
}

export type AssistantEvent = 'state' | 'error';

const LABEL_MAX = 120;

export class AssistantStore {
  private readonly slots = new Map<AssistantKey, AssistantSlot>();
  private readonly turns = new Map<AssistantKey, AssistantTurn[]>();
  private readonly subs = new Map<AssistantKey, Set<(e: AssistantEvent) => void>>();
  private token = 0;
  private readonly moved = new Map<AssistantKey, AssistantKey>();
  /** The message of the last 'error' event, per key. */
  readonly lastError = new Map<AssistantKey, string>();

  constructor(private readonly ops: AssistantOps) {}

  get(key: AssistantKey): AssistantSlot {
    let s = this.slots.get(key);
    if (!s) {
      s = { phase: 'idle', draft: '', error: null };
      this.slots.set(key, s);
    }
    return s;
  }

  /** Where a slot went after a rekey (the key itself when it did not move). */
  resolve(key: AssistantKey): AssistantKey {
    let k = key;
    for (let i = 0; i < 10 && this.moved.has(k); i++) k = this.moved.get(k) as AssistantKey;
    return k;
  }

  history(key: AssistantKey): AssistantTurn[] {
    return [...(this.turns.get(key) ?? [])];
  }

  busy(key: AssistantKey): boolean {
    const p = this.slots.get(key)?.phase;
    return p === 'running' || p === 'applying';
  }

  subscribe(key: AssistantKey, fn: (e: AssistantEvent) => void): () => void {
    let set = this.subs.get(key);
    if (!set) {
      set = new Set();
      this.subs.set(key, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }

  setDraft(key: AssistantKey, text: string): void {
    const s = this.get(key);
    s.draft = text;
  }

  send(key: AssistantKey): void {
    const cur = this.get(key);
    if (cur.phase === 'running' || cur.phase === 'applying') return;
    const instruction = cur.draft.trim();
    if (instruction === '') return;
    const token = ++this.token;
    this.slots.set(key, { phase: 'running', draft: cur.draft, startedAt: this.ops.now(), token });
    this.emit(key, 'state');
    const meetingPath = key === GLOBAL_KEY ? null : key.slice(2);
    // an earlier turn about a note that has since changed is dropped before it is sent again
    void this.ops.propose({ meetingPath, instruction, history: this.history(key) }).then(
      (proposal) => {
        const s = this.slots.get(key);
        if (!s || s.phase !== 'running' || s.token !== token) return;
        this.dropOutdated(key, proposal);
        const checked = new Set(proposal.result.actions.filter((a) => a.defaultOn).map((a) => a.action.id));
        this.pushTurn(key, {
          instruction,
          reply: proposal.result.reply,
          actionLabels: proposal.result.actions.map((a) => this.label(a.action, proposal)),
          applied: [],
          fingerprint: proposal.snapshot.meeting?.fingerprint ?? null,
        });
        this.slots.set(key, { phase: 'ready', draft: '', proposal, checked });
        this.emit(key, 'state');
      },
      (e: unknown) => {
        const s = this.slots.get(key);
        if (!s || s.phase !== 'running' || s.token !== token) return;
        this.slots.set(key, { phase: 'idle', draft: cur.draft, error: errorText(e) });
        this.emit(key, 'state');
      },
    );
  }

  cancel(key: AssistantKey): void {
    const s = this.slots.get(key);
    if (!s || s.phase !== 'running') return;
    this.token++;
    this.slots.set(key, { phase: 'idle', draft: s.draft, error: null });
    this.emit(key, 'state');
  }

  toggle(key: AssistantKey, id: string, on: boolean): void {
    const s = this.slots.get(key);
    if (!s || s.phase !== 'ready') return;
    if (on) s.checked.add(id);
    else s.checked.delete(id);
    this.emit(key, 'state');
  }

  apply(key: AssistantKey): void {
    const s = this.slots.get(key);
    if (!s || s.phase !== 'ready') return;
    const { proposal, checked, draft } = s;
    const ids = proposal.result.actions.filter((a) => checked.has(a.action.id) && a.action.type !== 'unsupported').map((a) => a.action.id);
    if (ids.length === 0) return;
    this.slots.set(key, { phase: 'applying', draft, proposal, checked });
    this.emit(key, 'state');
    void this.ops.apply(proposal, ids).then(
      (result) => {
        const labels = result.outcomes
          .filter((o) => o.status === 'applied')
          .map((o) => {
            const a = proposal.result.actions.find((x) => x.action.id === o.id);
            return a ? this.label(a.action, proposal) : o.id;
          });
        const t = this.turns.get(key);
        if (t && t.length > 0) t[t.length - 1].applied = labels;
        const next: AssistantSlot = { phase: 'done', draft, proposal, checked, result };
        const to = result.meetingPath && key !== GLOBAL_KEY ? meetingKey(result.meetingPath) : key;
        this.slots.set(key, next);
        if (to !== key) this.rekey(key, to);
        this.emit(to, 'state');
      },
      (e: unknown) => {
        this.slots.set(key, { phase: 'ready', draft, proposal, checked });
        this.lastError.set(key, errorText(e));
        this.emit(key, 'state');
        this.emit(key, 'error');
      },
    );
  }

  reset(key: AssistantKey): void {
    this.token++;
    this.turns.delete(key);
    this.slots.set(key, { phase: 'idle', draft: '', error: null });
    this.emit(key, 'state');
  }

  /** Back to the input box; the memory stays. `draft` defaults to what was typed last. */
  backToIdle(key: AssistantKey, draft?: string): void {
    const s = this.get(key);
    if (s.phase === 'running' || s.phase === 'applying') return;
    this.slots.set(key, { phase: 'idle', draft: draft ?? s.draft, error: null });
    this.emit(key, 'state');
  }

  /** After a project move the meeting has a new path; the slot and the memory follow it. */
  rekey(from: AssistantKey, to: AssistantKey): void {
    if (from === to) return;
    this.moved.delete(to);
    this.moved.set(from, to);
    const slot = this.slots.get(from);
    if (slot) this.slots.set(to, slot);
    this.slots.delete(from);
    const t = this.turns.get(from);
    if (t) this.turns.set(to, t);
    this.turns.delete(from);
    const subs = this.subs.get(from);
    if (subs) {
      const target = this.subs.get(to) ?? new Set();
      for (const fn of subs) target.add(fn);
      this.subs.set(to, target);
      this.subs.delete(from);
    }
  }

  private label(a: Parameters<typeof describeAssistantAction>[0], p: AssistantProposal): string {
    const v = describeAssistantAction(a, p.snapshot);
    const text = `${v.kindLabel}: ${v.before ?? v.after ?? v.title}`.replace(/\s+/g, ' ');
    return text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX)}…` : text;
  }

  /** Turns about an earlier state of the note were sent once already; they must not accumulate. */
  private dropOutdated(key: AssistantKey, p: AssistantProposal): void {
    const fp = p.snapshot.meeting?.fingerprint ?? null;
    const t = this.turns.get(key);
    if (t) this.turns.set(key, t.filter((x) => x.fingerprint === fp));
  }

  private pushTurn(key: AssistantKey, turn: AssistantTurn): void {
    const t = [...(this.turns.get(key) ?? []), turn].slice(-LIMITS.historyTurns);
    this.turns.set(key, t);
  }

  private emit(key: AssistantKey, e: AssistantEvent): void {
    for (const fn of [...(this.subs.get(key) ?? [])]) fn(e);
  }
}
