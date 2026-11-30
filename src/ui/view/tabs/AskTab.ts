import { MarkdownRenderer, Notice, Platform } from 'obsidian';
import type { MeetingDetail } from '../../../app/meetingReadModel';
import type { AskScope } from '../../../vault';
import type { FlowEvent } from '../../logic/flowStore';
import { ASK_SUGGESTIONS, qaItems, savedItemTitle, scopeLabel, type QaItem } from '../../logic/qa';
import { renderError, writeClipboard } from '../../util';
import { AdviceView } from '../AdviceView';
import { textButton } from '../dom';
import type { ScreenContext } from '../types';

export interface AskTabHooks {
  onWrite(): void;
  reload(): void;
}

/** Meeting path whose newest answer should be scrolled into view after the next render (set when an answer arrives). */
let scrollToNewest: string | null = null;

/** 질문 tab: chat-style questions about this meeting; the history is the meeting note's "asked" analyses. */
export class AskTab {
  private root!: HTMLElement;
  private historyEl!: HTMLElement;
  private liveEl!: HTMLElement;
  private composerEl!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private scopeEl!: HTMLElement;
  private readonly adviceHosts = new Map<string, HTMLElement>();
  private advice: { id: string; view: AdviceView } | null = null;
  private unsubscribe: (() => void) | null = null;
  private timer: number | null = null;
  private disposed = false;
  private items: QaItem[] = [];

  constructor(
    private readonly ctx: ScreenContext,
    private readonly detail: MeetingDetail,
    private readonly hooks: AskTabHooks,
  ) {}

  private get path(): string {
    return this.detail.doc.path;
  }
  private get flows() {
    return this.ctx.host.flows;
  }

  render(el: HTMLElement): void {
    this.root = el;
    el.empty();
    el.addClass('r2p-ask');
    this.items = qaItems(this.detail.qa);
    this.historyEl = el.createDiv({ cls: 'r2p-ask-history' });
    this.renderHistory();
    this.liveEl = el.createDiv({ cls: 'r2p-ask-live' });
    this.buildComposer(el);
    this.unsubscribe = this.flows.subscribe(this.path, (e) => this.onFlow(e));
    this.renderLive();
    this.syncAdvice();
    if (scrollToNewest === this.path) {
      scrollToNewest = null;
      window.requestAnimationFrame(() => this.historyEl.querySelector('.r2p-qa:last-child')?.scrollIntoView({ block: 'start' }));
    }
  }

  /** The tab became visible. */
  onShow(): void {
    this.syncAdvice();
  }

  // ---------------------------------------------------------------- history

  private renderHistory(): void {
    const el = this.historyEl;
    el.empty();
    this.adviceHosts.clear();
    if (this.items.length === 0 && this.flows.get(this.path).ask.phase === 'idle') {
      const empty = el.createDiv({ cls: 'r2p-ask-empty' });
      empty.createDiv({ cls: 'r2p-empty-title', text: '이 회의에 대해 무엇이든 물어보세요.' });
      empty.createDiv({ cls: 'r2p-empty-sub', text: '답변은 회의 노트의 "추가 분석"에 저장됩니다.' });
      const chips = empty.createDiv({ cls: 'r2p-presets r2p-ask-chips' });
      for (const s of ASK_SUGGESTIONS) {
        const b = textButton(chips, s, () => {
          this.input.value = s;
          this.onInput();
          this.input.focus();
        });
        b.addClass('r2p-chip');
      }
      return;
    }
    for (const it of this.items) this.renderItem(el, it);
  }

  private renderItem(parent: HTMLElement, it: QaItem): void {
    const wrap = parent.createDiv({ cls: 'r2p-qa', attr: { 'data-id': it.id } });
    wrap.createDiv({ cls: 'r2p-bubble is-q', text: it.question });
    const ans = wrap.createDiv({ cls: 'r2p-bubble is-a' });
    const md = ans.createDiv({ cls: 'r2p-md markdown-rendered' });
    void MarkdownRenderer.render(this.ctx.host.app, it.answer, md, this.path, this.ctx.component);
    const foot = wrap.createDiv({ cls: 'r2p-qa-foot' });
    foot.createSpan({ cls: 'r2p-hint', text: [it.dateLabel, scopeLabel(it.scope), it.model].filter((x) => x).join(' · ') });
    const btns = foot.createDiv({ cls: 'r2p-qa-btns' });
    textButton(btns, '복사', () => void writeClipboard(it.answer).then((ok) => new Notice(ok ? '답변을 복사했습니다.' : '복사하지 못했습니다.')), { icon: 'copy' });
    textButton(btns, '반영 제안 받기', () => this.advise(it), { icon: 'sparkles' });
    this.adviceHosts.set(it.id, wrap.createDiv({ cls: 'r2p-advice r2p-qa-advice' }));
  }

  private advise(it: QaItem): void {
    if (!this.ctx.host.actions.ensureKeys('llm')) return;
    const slot = this.flows.get(this.path).advice;
    if (slot.phase === 'running') {
      new Notice('이미 분석 중인 요청이 있습니다. 끝난 뒤 다시 시도해 주세요.');
      return;
    }
    this.hooks.onWrite();
    this.flows.startAdvise(this.path, it.id);
  }

  /** Mounts the advice view under the answer it belongs to. */
  private syncAdvice(): void {
    const slot = this.flows.get(this.path).advice;
    const id = slot.phase === 'idle' ? null : slot.analysisId;
    const host = id !== null ? (this.adviceHosts.get(id) ?? null) : null;
    if (this.advice && (this.advice.id !== id || !host)) {
      this.advice.view.dispose();
      this.adviceHosts.get(this.advice.id)?.empty();
      this.advice = null;
    }
    if (id !== null && host) {
      if (!this.advice) {
        this.advice = { id, view: new AdviceView(this.ctx, host, this.path, (x) => this.titleOf(x)) };
      }
      this.advice.view.render();
      host.scrollIntoView({ block: 'nearest' });
    }
  }

  private titleOf(id: string): string {
    const a = this.detail.qa.find((x) => x.id === id);
    return a ? savedItemTitle(a) : id;
  }

  // ---------------------------------------------------------------- pending / error bubbles

  private renderLive(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    const el = this.liveEl;
    el.empty();
    const slot = this.flows.get(this.path).ask;
    if (slot.phase === 'idle') return;
    el.createDiv({ cls: 'r2p-bubble is-q', text: slot.question });
    if (slot.phase === 'running') {
      const b = el.createDiv({ cls: 'r2p-bubble is-a is-pending', attr: { role: 'status' } });
      b.createSpan({ cls: 'r2p-spinner', attr: { 'aria-hidden': 'true' } });
      const body = b.createDiv({ cls: 'r2p-progress-body' });
      body.createDiv({ cls: 'r2p-progress-title', text: '답변을 만드는 중… (보통 10~40초)' });
      const t = body.createDiv({ cls: 'r2p-hint' });
      const tick = (): void => t.setText(`${Math.max(0, Math.round((Date.now() - slot.startedAt) / 1000))}초 경과 · 화면을 옮겨도 계속 진행됩니다.`);
      tick();
      this.timer = window.setInterval(tick, 1000);
      textButton(body, '취소', () => this.flows.cancelAsk(this.path));
    } else {
      const b = el.createDiv({ cls: 'r2p-bubble is-a is-failed' });
      if (slot.answer) {
        b.createDiv({ cls: 'r2p-md', text: slot.answer.answer });
        b.createDiv({ cls: 'r2p-hint r2p-change-disabled', text: '노트에 저장하지 못했습니다.' });
      }
      renderError(b, slot.error, { 'open-settings': () => this.ctx.host.actions.openSettings() });
      const bar = b.createDiv({ cls: 'r2p-errorbox-actions' });
      if (slot.saveFailed) textButton(bar, '다시 저장', () => this.flows.retrySaveAnswer(this.path), { cta: true });
      else textButton(bar, '다시 보내기', () => this.send(slot.question, slot.scope), { cta: true });
      textButton(bar, '닫기', () => this.flows.dismissAskError(this.path));
    }
    el.scrollIntoView({ block: 'nearest' });
  }

  private onFlow(e: FlowEvent): void {
    if (this.disposed) return;
    if (e === 'asked') {
      scrollToNewest = this.path;
      this.hooks.onWrite();
      this.hooks.reload();
      return;
    }
    if (e === 'saved' || e === 'applied') {
      this.hooks.onWrite();
      this.hooks.reload();
    }
    if (e === 'check') {
      this.advice?.view.handle(e);
      return;
    }
    this.renderLive();
    this.syncAdvice();
    this.updateSend();
    if (this.historyEl.childElementCount === 0 || this.historyEl.querySelector('.r2p-ask-empty')) this.renderHistory();
    // Text restored after a failure or a cancel.
    const d = this.flows.get(this.path).askDraft;
    if (this.input.value === '' && d.text !== '') {
      this.input.value = d.text;
      this.grow();
    }
  }

  // ---------------------------------------------------------------- composer

  private buildComposer(el: HTMLElement): void {
    const c = el.createDiv({ cls: 'r2p-composer' });
    this.composerEl = c;
    const d = this.flows.get(this.path).askDraft;
    this.scopeEl = c.createDiv({ cls: 'r2p-segmented r2p-composer-scope', attr: { role: 'radiogroup', 'aria-label': '참고 범위' } });
    if (this.detail.transcript === null && d.scope === 'transcript') this.flows.setAskDraft(this.path, { scope: 'summary' });
    this.paintScope();
    const row = c.createDiv({ cls: 'r2p-composer-row' });
    this.input = row.createEl('textarea', {
      cls: 'r2p-composer-input',
      attr: { rows: '1', placeholder: '이 회의에 대해 질문하세요', 'aria-label': '질문', enterkeyhint: 'send' },
    });
    this.input.value = this.flows.get(this.path).askDraft.text;
    this.input.addEventListener('input', () => this.onInput());
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !Platform.isMobile) {
        e.preventDefault();
        this.submit();
      }
    });
    this.input.addEventListener('focus', () => {
      window.setTimeout(() => {
        if (!this.disposed) c.scrollIntoView({ block: 'end' });
      }, 300);
    });
    this.sendBtn = textButton(row, '보내기', () => this.submit(), { cta: true, icon: 'send', cls: 'r2p-send' });
    this.grow();
    this.updateSend();
  }

  private paintScope(): void {
    const el = this.scopeEl;
    el.empty();
    const scopes: { id: AskScope; label: string }[] = [{ id: 'summary', label: '정리본 기준' }];
    if (this.detail.transcript !== null) scopes.push({ id: 'transcript', label: '전사 기준' });
    el.toggleClass('r2p-hidden', scopes.length < 2);
    const cur = this.flows.get(this.path).askDraft.scope;
    for (const s of scopes) {
      const on = s.id === cur;
      const b = el.createEl('button', { cls: on ? 'is-selected' : '', text: s.label, attr: { type: 'button', role: 'radio', 'aria-checked': String(on) } });
      b.addEventListener('click', () => {
        this.flows.setAskDraft(this.path, { scope: s.id });
        this.paintScope();
      });
    }
  }

  private onInput(): void {
    this.flows.setAskDraft(this.path, { text: this.input.value });
    this.grow();
    this.updateSend();
  }

  private grow(): void {
    const el = this.input;
    el.style.height = 'auto';
    const line = parseFloat(getComputedStyle(el).lineHeight) || 22;
    const max = line * 6 + 16;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }

  private updateSend(): void {
    this.sendBtn.disabled = this.input.value.trim() === '' || this.flows.get(this.path).ask.phase === 'running';
  }

  private submit(): void {
    const q = this.input.value.trim();
    if (q === '') return;
    this.send(q, this.flows.get(this.path).askDraft.scope);
  }

  private send(question: string, scope: AskScope): void {
    if (!this.ctx.host.actions.ensureKeys('llm')) return;
    if (this.flows.get(this.path).ask.phase === 'running') return;
    this.input.value = '';
    this.grow();
    this.flows.startAsk(this.path, question, scope);
    this.renderHistory();
    this.updateSend();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.advice?.view.dispose();
    if (this.timer !== null) window.clearInterval(this.timer);
  }
}
