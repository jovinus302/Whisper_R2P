import { adviseAttached, applyAdvice, askMeeting, notesConfig, reviseAdviceFor, type AppDeps } from '../../app';
import { openActions, readProjectContext } from '../../context';
import { attachExternalAnswer } from '../../share';
import { normalizeRoot, type Advice, type AnalysisEntry, type ApplyResult, type AskResult, type AskScope } from '../../vault';
import type { LiveProject } from './changeView';

/**
 * Per-meeting state of the GPT round trip and the Q&A that must outlive the screen: drafts, a running advice or ask
 * request, the advice under review and which proposals are ticked. Lives on the plugin; the tabs only render it.
 */

export type PasteSource = 'chatgpt' | 'claude' | 'other';

export interface PasteDraft {
  text: string;
  source: PasteSource;
  question: string;
  /** The 요청 field of step 1. */
  request: string;
  kind: string;
}

export type AdviceSlot =
  | { phase: 'idle'; notice: string | null }
  | { phase: 'running'; step: 'saving' | 'analyzing' | 'revising'; analysisId: string | null; startedAt: number; token: number }
  | {
      phase: 'ready';
      advice: Advice;
      analysisId: string;
      live: LiveProject | null;
      checked: Set<string>;
      applying: boolean;
      result: ApplyResult | null;
      notice: string | null;
      applyError: unknown;
    }
  | { phase: 'failed'; error: unknown; analysisId: string | null; action: 'advise' | 'paste' };

export type AskSlot =
  | { phase: 'idle' }
  | { phase: 'running'; question: string; scope: AskScope; startedAt: number; token: number }
  | { phase: 'failed'; question: string; scope: AskScope; error: unknown; answer: AskResult | null; saveFailed: boolean };

export interface FlowState {
  draft: PasteDraft;
  askDraft: { text: string; scope: AskScope };
  advice: AdviceSlot;
  ask: AskSlot;
}

export type FlowEvent = 'state' | 'check' | 'saved' | 'applied' | 'asked';

export interface FlowOps {
  attach(path: string, input: { text: string; source: PasteSource; question: string | null }): Promise<AnalysisEntry>;
  advise(path: string, analysisId: string): Promise<Advice>;
  revise(advice: Advice, instruction: string): Promise<Advice>;
  apply(advice: Advice, ids: string[]): Promise<ApplyResult>;
  ask(path: string, question: string, scope: AskScope): Promise<AskResult>;
  saveAsked(path: string, r: AskResult): Promise<AnalysisEntry>;
  loadLive(project: string): Promise<LiveProject | null>;
  now(): number;
}

export function realFlowOps(getDeps: () => AppDeps): FlowOps {
  return {
    async attach(path, input) {
      const deps = getDeps();
      const r = await attachExternalAnswer(deps.vault, {
        meetingPath: path,
        text: input.text,
        origin: { kind: 'pasted', source: input.source, label: null },
        question: input.question,
        model: null,
        now: deps.now(),
      });
      return r.entry;
    },
    advise: (path, id) => adviseAttached(getDeps(), path, id),
    revise: (advice, instruction) => reviseAdviceFor(getDeps(), advice, instruction),
    apply: (advice, ids) => applyAdvice(getDeps(), advice, ids),
    ask: (path, question, scope) => askMeeting(getDeps(), { meetingPath: path, question, scope }),
    async saveAsked(path, r) {
      const deps = getDeps();
      const att = await attachExternalAnswer(deps.vault, {
        meetingPath: path,
        text: r.answer,
        origin: { kind: 'asked', model: r.model, scope: r.scope },
        question: r.question,
        model: r.model,
        now: deps.now(),
      });
      return att.entry;
    },
    async loadLive(project) {
      const deps = getDeps();
      const ctx = await readProjectContext(deps.vault, normalizeRoot(notesConfig(deps.settings).rootFolder), project);
      if (!ctx) return null;
      return {
        state: ctx.state,
        openActions: openActions(ctx).map((a) => ({ id: a.id, task: a.task, owner: a.owner, ownerInferred: a.ownerInferred, due: a.due })),
      };
    },
    now: () => Date.now(),
  };
}

function freshState(): FlowState {
  return {
    draft: { text: '', source: 'chatgpt', question: '', request: '', kind: 'summary' },
    askDraft: { text: '', scope: 'summary' },
    advice: { phase: 'idle', notice: null },
    ask: { phase: 'idle' },
  };
}

export class FlowStore {
  private readonly states = new Map<string, FlowState>();
  private readonly subs = new Map<string, Set<(e: FlowEvent) => void>>();
  private token = 0;

  constructor(private readonly ops: FlowOps) {}

  get(path: string): FlowState {
    let s = this.states.get(path);
    if (!s) {
      s = freshState();
      this.states.set(path, s);
    }
    return s;
  }

  /** True while a request for this meeting is in flight (used for the tab dot). */
  busy(path: string): boolean {
    const s = this.states.get(path);
    return !!s && (s.advice.phase === 'running' || s.ask.phase === 'running');
  }

  /** The meeting has an advice waiting for review. */
  reviewing(path: string): boolean {
    return this.states.get(path)?.advice.phase === 'ready';
  }

  subscribe(path: string, fn: (e: FlowEvent) => void): () => void {
    let set = this.subs.get(path);
    if (!set) {
      set = new Set();
      this.subs.set(path, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  private emit(path: string, e: FlowEvent = 'state'): void {
    for (const fn of [...(this.subs.get(path) ?? [])]) {
      try {
        fn(e);
      } catch {
        // a broken view must not break the flow
      }
    }
  }

  private setAdvice(path: string, slot: AdviceSlot, e: FlowEvent = 'state'): void {
    this.get(path).advice = slot;
    this.emit(path, e);
  }

  // ---------------------------------------------------------------- GPT round trip

  /** Saves the draft as an additional analysis, then asks for the advice. */
  startPaste(path: string): void {
    const s = this.get(path);
    const d = s.draft;
    if (s.advice.phase === 'running' || d.text.trim() === '') return;
    const token = ++this.token;
    const startedAt = this.ops.now();
    this.setAdvice(path, { phase: 'running', step: 'saving', analysisId: null, startedAt, token });
    void (async () => {
      let entry: AnalysisEntry;
      try {
        entry = await this.ops.attach(path, { text: d.text, source: d.source, question: d.question.trim() || null });
      } catch (e) {
        if (this.stale(path, token)) return;
        this.setAdvice(path, { phase: 'failed', error: e, analysisId: null, action: 'paste' });
        return;
      }
      d.text = '';
      d.question = '';
      this.emit(path, 'saved');
      await this.runAdvise(path, entry.id, token, startedAt);
    })();
  }

  /** Advice for an analysis that is already saved in the note. */
  startAdvise(path: string, analysisId: string): void {
    const s = this.get(path);
    if (s.advice.phase === 'running') return;
    const token = ++this.token;
    void this.runAdvise(path, analysisId, token, this.ops.now());
  }

  retry(path: string): void {
    const s = this.get(path).advice;
    if (s.phase !== 'failed') return;
    if (s.action === 'advise' && s.analysisId) this.startAdvise(path, s.analysisId);
    else if (s.action === 'paste') this.startPaste(path);
  }

  private stale(path: string, token: number): boolean {
    const a = this.get(path).advice;
    return a.phase !== 'running' || a.token !== token;
  }

  private async runAdvise(path: string, analysisId: string, token: number, startedAt: number): Promise<void> {
    this.setAdvice(path, { phase: 'running', step: 'analyzing', analysisId, startedAt, token });
    try {
      const advice = await this.ops.advise(path, analysisId);
      if (this.stale(path, token)) return;
      let live: LiveProject | null = null;
      if (advice.project !== null) {
        try {
          live = await this.ops.loadLive(advice.project);
        } catch {
          live = null;
        }
      }
      if (this.stale(path, token)) return;
      this.setAdvice(path, { phase: 'ready', advice, analysisId, live, checked: new Set(), applying: false, result: null, notice: null, applyError: null });
    } catch (e) {
      if (this.stale(path, token)) return;
      this.setAdvice(path, { phase: 'failed', error: e, analysisId, action: 'advise' });
    }
  }

  /** Stops waiting for a running advice request (the request itself cannot be aborted; its result is dropped). */
  cancelAdvice(path: string): void {
    const a = this.get(path).advice;
    if (a.phase !== 'running' || a.step === 'saving') return;
    this.token++;
    const saved = a.analysisId !== null;
    this.setAdvice(path, {
      phase: 'idle',
      notice: saved ? '분석을 취소했습니다. 답변은 이 회의의 추가 분석으로 저장되어 있습니다.' : '분석을 취소했습니다.',
    });
  }

  dismissAdvice(path: string): void {
    this.setAdvice(path, { phase: 'idle', notice: null });
  }

  toggle(path: string, id: string, on?: boolean): void {
    const a = this.get(path).advice;
    if (a.phase !== 'ready' || a.applying || a.result) return;
    const want = on ?? !a.checked.has(id);
    if (want) a.checked.add(id);
    else a.checked.delete(id);
    this.emit(path, 'check');
  }

  setChecked(path: string, ids: string[]): void {
    const a = this.get(path).advice;
    if (a.phase !== 'ready' || a.applying || a.result) return;
    a.checked = new Set(ids);
    this.emit(path, 'check');
  }

  /** Re-runs the advice with a follow-up instruction; the previous advice stays when it fails. */
  revise(path: string, instruction: string): void {
    const a = this.get(path).advice;
    if (a.phase !== 'ready' || a.applying || a.result || instruction.trim() === '') return;
    const token = ++this.token;
    const { advice, analysisId } = a;
    this.setAdvice(path, { phase: 'running', step: 'revising', analysisId, startedAt: this.ops.now(), token });
    void (async () => {
      try {
        const next = await this.ops.revise(advice, instruction.trim());
        if (this.stale(path, token)) return;
        let live: LiveProject | null = null;
        if (next.project !== null) {
          try {
            live = await this.ops.loadLive(next.project);
          } catch {
            live = null;
          }
        }
        if (this.stale(path, token)) return;
        this.setAdvice(path, { phase: 'ready', advice: next, analysisId, live, checked: new Set(), applying: false, result: null, notice: null, applyError: null });
      } catch (e) {
        if (this.stale(path, token)) return;
        this.setAdvice(path, {
          phase: 'ready',
          advice,
          analysisId,
          live: null,
          checked: new Set(),
          applying: false,
          result: null,
          notice: '다시 분석하지 못했습니다. 이전 제안을 그대로 보여 드립니다.',
          applyError: e,
        });
      }
    })();
  }

  /** Applies exactly the ticked proposals. */
  apply(path: string): void {
    const a = this.get(path).advice;
    if (a.phase !== 'ready' || a.applying || a.result || a.checked.size === 0) return;
    a.applying = true;
    a.notice = null;
    a.applyError = null;
    this.emit(path);
    const ids = [...a.checked];
    void (async () => {
      try {
        const r = await this.ops.apply(a.advice, ids);
        a.result = r;
        a.applying = false;
        this.emit(path, 'applied');
      } catch (e) {
        a.applying = false;
        a.applyError = e;
        this.emit(path);
      }
    })();
  }

  // ---------------------------------------------------------------- draft helpers

  setDraft(path: string, patch: Partial<PasteDraft>): void {
    Object.assign(this.get(path).draft, patch);
  }

  setAskDraft(path: string, patch: Partial<FlowState['askDraft']>): void {
    Object.assign(this.get(path).askDraft, patch);
  }

  // ---------------------------------------------------------------- Q&A

  startAsk(path: string, question: string, scope: AskScope): void {
    const s = this.get(path);
    const q = question.trim();
    if (q === '' || s.ask.phase === 'running') return;
    const token = ++this.token;
    s.askDraft.text = '';
    this.setAsk(path, { phase: 'running', question: q, scope, startedAt: this.ops.now(), token });
    void (async () => {
      let r: AskResult;
      try {
        r = await this.ops.ask(path, q, scope);
      } catch (e) {
        if (this.askStale(path, token)) return;
        s.askDraft.text = q;
        this.setAsk(path, { phase: 'failed', question: q, scope, error: e, answer: null, saveFailed: false });
        return;
      }
      if (this.askStale(path, token)) return;
      await this.saveAnswer(path, r, token);
    })();
  }

  private async saveAnswer(path: string, r: AskResult, token: number): Promise<void> {
    try {
      await this.ops.saveAsked(path, r);
    } catch (e) {
      if (this.askStale(path, token)) return;
      this.setAsk(path, { phase: 'failed', question: r.question, scope: r.scope, error: e, answer: r, saveFailed: true });
      return;
    }
    if (this.askStale(path, token)) return;
    this.setAsk(path, { phase: 'idle' }, 'asked');
  }

  /** After "노트에 저장하지 못했습니다": try to save the good answer again. */
  retrySaveAnswer(path: string): void {
    const a = this.get(path).ask;
    if (a.phase !== 'failed' || !a.answer) return;
    const token = ++this.token;
    this.setAsk(path, { phase: 'running', question: a.question, scope: a.scope, startedAt: this.ops.now(), token });
    void this.saveAnswer(path, a.answer, token);
  }

  /** Stops waiting for a running question and puts the text back into the composer. */
  cancelAsk(path: string): void {
    const s = this.get(path);
    const a = s.ask;
    if (a.phase !== 'running') return;
    this.token++;
    s.askDraft.text = a.question;
    this.setAsk(path, { phase: 'idle' });
  }

  dismissAskError(path: string): void {
    const a = this.get(path).ask;
    if (a.phase === 'failed') this.setAsk(path, { phase: 'idle' });
  }

  private askStale(path: string, token: number): boolean {
    const a = this.get(path).ask;
    return a.phase !== 'running' || a.token !== token;
  }

  private setAsk(path: string, slot: AskSlot, e: FlowEvent = 'state'): void {
    this.get(path).ask = slot;
    this.emit(path, e);
  }
}
