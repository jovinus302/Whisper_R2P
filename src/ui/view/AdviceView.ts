import { MarkdownRenderer } from 'obsidian';
import { formatHms, noteNameFromPath, type Advice } from '../../vault';
import { describeChange, type ChangeView } from '../logic/changeView';
import { diffLines } from '../logic/diff';
import type { FlowEvent, FlowStore } from '../logic/flowStore';
import { renderError } from '../util';
import { textButton } from './dom';
import type { ScreenContext } from './types';

const STEP_TEXT = {
  saving: '답변을 노트에 저장하는 중…',
  analyzing: '분석 중… (보통 30초~1분)',
  revising: '다시 분석 중… (보통 30초~1분)',
} as const;

/**
 * Renders the advice slot of one meeting: progress with cancel, a friendly error, or the review (AI comment as
 * markdown, one card per proposed change with before/after and an approve toggle, apply bar, result).
 * All state lives in the FlowStore; this view only draws it and can be recreated at any time.
 */
export class AdviceView {
  private timer: number | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private cardEls = new Map<string, { card: HTMLElement; box: HTMLInputElement }>();
  private generation = 0;
  private reviseText = '';

  constructor(
    private readonly ctx: ScreenContext,
    private readonly el: HTMLElement,
    private readonly path: string,
    private readonly titleOf: (analysisId: string) => string,
  ) {}

  private get store(): FlowStore {
    return this.ctx.host.flows;
  }

  handle(e: FlowEvent): void {
    if (e === 'check') this.refreshChecks();
    else if (e === 'state' || e === 'applied') this.render();
  }

  dispose(): void {
    this.stopTimer();
    this.generation++;
  }

  private stopTimer(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  render(): void {
    this.stopTimer();
    this.generation++;
    this.cardEls.clear();
    this.applyBtn = null;
    const el = this.el;
    el.empty();
    const slot = this.store.get(this.path).advice;
    switch (slot.phase) {
      case 'idle':
        if (slot.notice) el.createDiv({ cls: 'r2p-hint', text: slot.notice });
        return;
      case 'running':
        this.renderRunning(slot);
        return;
      case 'failed':
        this.renderFailed(slot);
        return;
      case 'ready':
        this.renderReady(slot);
        return;
    }
  }

  // ---------------------------------------------------------------- running / failed

  private renderRunning(slot: Extract<ReturnType<FlowStore['get']>['advice'], { phase: 'running' }>): void {
    const box = this.el.createDiv({ cls: 'r2p-progress', attr: { role: 'status' } });
    box.createSpan({ cls: 'r2p-spinner', attr: { 'aria-hidden': 'true' } });
    const body = box.createDiv({ cls: 'r2p-progress-body' });
    body.createDiv({ cls: 'r2p-progress-title', text: STEP_TEXT[slot.step] });
    if (slot.analysisId) body.createDiv({ cls: 'r2p-hint', text: `대상: ${this.titleOf(slot.analysisId)}` });
    const elapsed = body.createDiv({ cls: 'r2p-hint' });
    const tick = (): void => elapsed.setText(`${Math.max(0, Math.round((Date.now() - slot.startedAt) / 1000))}초 경과`);
    tick();
    this.timer = window.setInterval(tick, 1000);
    if (slot.step !== 'saving') {
      const bar = body.createDiv({ cls: 'r2p-progress-actions' });
      textButton(bar, '취소', () => this.store.cancelAdvice(this.path));
      body.createDiv({ cls: 'r2p-hint', text: '화면을 옮겨도 계속 진행됩니다.' });
    }
  }

  private renderFailed(slot: Extract<ReturnType<FlowStore['get']>['advice'], { phase: 'failed' }>): void {
    const { el } = this;
    renderError(el, slot.error, {
      'open-settings': () => this.ctx.host.actions.openSettings(),
      retry: () => this.store.retry(this.path),
    });
    if (slot.action === 'advise') {
      el.createDiv({ cls: 'r2p-hint', text: '붙여넣은 답변은 이 회의의 추가 분석으로 이미 저장되어 있습니다.' });
    }
    const bar = el.createDiv({ cls: 'r2p-errorbox-actions' });
    textButton(bar, '다시 시도', () => this.store.retry(this.path), { cta: true });
    textButton(bar, '닫기', () => this.store.dismissAdvice(this.path));
  }

  // ---------------------------------------------------------------- review

  private renderReady(slot: Extract<ReturnType<FlowStore['get']>['advice'], { phase: 'ready' }>): void {
    const { el } = this;
    const a: Advice = slot.advice;
    const done = slot.result !== null;
    el.createDiv({ cls: 'r2p-advice-src', text: `분석 대상: ${this.titleOf(slot.analysisId)}` });

    // AI comment, rendered as markdown.
    const proseWrap = el.createDiv({ cls: 'r2p-advice-prose-wrap' });
    proseWrap.createDiv({ cls: 'r2p-subtitle', text: 'AI 조언' });
    const prose = proseWrap.createDiv({ cls: 'r2p-advice-prose r2p-md markdown-rendered' });
    void MarkdownRenderer.render(this.ctx.host.app, a.prose, prose, this.path, this.ctx.component);

    if (slot.notice) el.createDiv({ cls: 'r2p-hint r2p-advice-note', text: slot.notice });

    // Proposals.
    const project = a.project;
    const views = a.changes.map((c) => describeChange(c, project, slot.live));
    if (views.length === 0) {
      el.createDiv({ cls: 'r2p-empty', text: '반영할 제안이 없습니다. 답변은 회의 노트의 "추가 분석"에 저장되어 있습니다.' });
    } else {
      const head = el.createDiv({ cls: 'r2p-changes-head' });
      head.createDiv({ cls: 'r2p-subtitle', text: `반영 제안 ${views.length}건` });
      if (!done) {
        head.createDiv({ cls: 'r2p-hint', text: '노트에 반영할 항목을 골라 승인하세요. 승인한 항목만 적용됩니다.' });
        const sel = head.createDiv({ cls: 'r2p-changes-sel' });
        textButton(sel, '모두 승인', () => this.store.setChecked(this.path, views.filter((v) => v.disabledReason === null).map((v) => v.id)));
        textButton(sel, '모두 해제', () => this.store.setChecked(this.path, []));
      }
      const list = el.createDiv({ cls: 'r2p-changes' });
      const appliedIds = new Set(slot.result?.applied ?? []);
      const skipped = new Map((slot.result?.skipped ?? []).map((s) => [s.id, s.reason]));
      for (const v of views) this.renderCard(list, v, slot.checked.has(v.id), done, appliedIds.has(v.id), skipped.get(v.id) ?? null, a);
    }
    if (a.dropped.length > 0) {
      const d = el.createEl('details', { cls: 'r2p-details' });
      d.createEl('summary', { text: `검증을 통과하지 못해 제외한 제안 ${a.dropped.length}건` });
      const ul = d.createEl('ul');
      for (const x of a.dropped) ul.createEl('li', { text: x.reason });
    }

    // Follow-up instruction.
    if (!done) {
      const f = el.createEl('details', { cls: 'r2p-details r2p-revise' });
      f.createEl('summary', { text: '조언 고쳐 받기' });
      const row = f.createDiv({ cls: 'r2p-revise-row' });
      const input = row.createEl('input', { type: 'text', placeholder: '예: 이건 결정이 아니라 의견이야' });
      input.value = this.reviseText;
      input.addEventListener('input', () => (this.reviseText = input.value));
      textButton(row, '다시 분석', () => {
        this.store.revise(this.path, input.value);
        this.reviseText = '';
      });
    }

    if (done && slot.result) this.renderResult(slot.result, a);
    if (slot.applyError) renderError(el, slot.applyError, { 'open-settings': () => this.ctx.host.actions.openSettings() });

    // Action bar.
    const bar = el.createDiv({ cls: 'r2p-actionbar' });
    if (done) {
      textButton(bar, '닫기', () => this.store.dismissAdvice(this.path), { cta: true });
    } else {
      this.applyBtn = textButton(bar, '', () => this.store.apply(this.path), { cta: true, icon: 'check' });
      textButton(bar, '닫기', () => this.store.dismissAdvice(this.path));
    }
    this.refreshChecks();
  }

  private renderCard(parent: HTMLElement, v: ChangeView, checked: boolean, done: boolean, applied: boolean, skipped: string | null, a: Advice): void {
    const disabled = v.disabledReason !== null || done;
    const card = parent.createEl('label', { cls: 'r2p-change' });
    if (v.disabledReason !== null) card.addClass('is-disabled');
    if (applied) card.addClass('is-applied');
    const head = card.createDiv({ cls: 'r2p-change-head' });
    const box = head.createEl('input', { type: 'checkbox', cls: 'r2p-change-box', attr: { 'aria-label': `${v.title} 승인` } });
    box.checked = checked || applied;
    box.disabled = disabled;
    box.addEventListener('change', () => this.store.toggle(this.path, v.id, box.checked));
    const titleBox = head.createDiv({ cls: 'r2p-change-title-box' });
    const kindRow = titleBox.createDiv({ cls: 'r2p-change-kindrow' });
    kindRow.createSpan({ cls: 'r2p-change-kind', text: v.kindLabel });
    if (applied) kindRow.createSpan({ cls: 'r2p-pill is-accent', text: '적용됨' });
    else if (skipped !== null) kindRow.createSpan({ cls: 'r2p-pill is-warn', text: '건너뜀' });
    else if (!done) kindRow.createSpan({ cls: 'r2p-change-approve', text: box.checked ? '승인됨' : '승인 안 함' });
    titleBox.createDiv({ cls: 'r2p-change-title', text: v.title });
    card.createDiv({ cls: 'r2p-change-target', text: `→ ${v.target}` });

    const body = card.createDiv({ cls: 'r2p-change-body' });
    if (v.pairs.length > 0) {
      body.addClass('has-both');
      for (const p of v.pairs) {
        this.beforeAfter(body, p.before, p.after, p.badge);
      }
    } else if (v.before !== null && v.after !== null) {
      const c = a.changes.find((x) => x.id === v.id);
      if (c?.kind === 'update_state' && (v.before.includes('\n') || v.after.includes('\n'))) {
        const diff = body.createDiv({ cls: 'r2p-diff' });
        for (const op of diffLines(v.before, v.after)) {
          if (op.op === 'same') diff.createDiv({ cls: 'r2p-diff-same', text: op.text === '' ? ' ' : op.text });
          else diff.createDiv({ cls: op.op === 'add' ? 'r2p-diff-add' : 'r2p-diff-del', text: `${op.op === 'add' ? '+ ' : '- '}${op.text}` });
        }
      } else {
        body.addClass('has-both');
        this.beforeAfter(body, v.before, v.after, null);
      }
    } else if (v.after !== null) {
      const x = body.createDiv({ cls: 'r2p-after' });
      x.createDiv({ cls: 'r2p-ba-label', text: '추가될 내용' });
      x.createDiv({ cls: 'r2p-ba-text', text: v.after });
    }
    if (v.note) card.createDiv({ cls: 'r2p-hint', text: v.note });
    if (v.disabledReason) card.createDiv({ cls: 'r2p-hint r2p-change-disabled', text: v.disabledReason });
    if (skipped !== null) card.createDiv({ cls: 'r2p-hint r2p-change-disabled', text: `건너뜀: ${skipped}` });
    const c = a.changes.find((x) => x.id === v.id);
    if (c?.rationale) card.createDiv({ cls: 'r2p-hint', text: c.rationale });
    for (const ev of c?.evidence ?? []) {
      const ts = ev.timestamp !== null ? `[${formatHms(ev.timestamp)}] ` : '';
      card.createDiv({
        cls: ev.verified ? 'r2p-evidence r2p-evidence-ok' : 'r2p-evidence r2p-evidence-warn',
        text: ev.verified ? `✓ ${ts}"${ev.quote}"` : `⚠ "${ev.quote}" — 전사에서 찾지 못했습니다`,
      });
    }
    if (done) card.addClass('is-done');
    this.cardEls.set(v.id, { card, box });
    box.addEventListener('change', () => card.toggleClass('is-checked', box.checked));
    card.toggleClass('is-checked', box.checked);
  }

  private beforeAfter(parent: HTMLElement, before: string, after: string, badge: string | null): void {
    const pair = parent.createDiv({ cls: 'r2p-ba' });
    const b = pair.createDiv({ cls: 'r2p-before' });
    b.createDiv({ cls: 'r2p-ba-label', text: '지금' });
    b.createDiv({ cls: 'r2p-ba-text', text: before });
    const x = pair.createDiv({ cls: 'r2p-after' });
    const lab = x.createDiv({ cls: 'r2p-ba-label', text: '바뀐 뒤' });
    if (badge) lab.createSpan({ cls: 'r2p-pill is-muted', text: badge });
    x.createDiv({ cls: 'r2p-ba-text', text: after });
  }

  /** In-place update after a tick (no re-render, keeps scroll and focus). */
  private refreshChecks(): void {
    const slot = this.store.get(this.path).advice;
    if (slot.phase !== 'ready') return;
    for (const [id, { card, box }] of this.cardEls) {
      const on = slot.checked.has(id);
      if (!slot.result) box.checked = on;
      card.toggleClass('is-checked', box.checked);
      const approve = card.querySelector('.r2p-change-approve');
      if (approve) approve.setText(box.checked ? '승인됨' : '승인 안 함');
    }
    const btn = this.applyBtn;
    if (btn) {
      const n = slot.checked.size;
      btn.disabled = n === 0 || slot.applying;
      const label = btn.querySelector('span:not(.r2p-btn-icon)');
      label?.setText(slot.applying ? '적용 중…' : n === 0 ? '선택한 변경 적용' : `선택한 변경 ${n}건 적용`);
    }
  }

  private renderResult(r: NonNullable<Extract<ReturnType<FlowStore['get']>['advice'], { phase: 'ready' }>['result']>, a: Advice): void {
    const box = this.el.createDiv({ cls: 'r2p-result-box' });
    const titleOf = (id: string): string => a.changes.find((c) => c.id === id)?.label ?? id;
    box.createDiv({ cls: 'r2p-result-title', text: `${r.applied.length}건을 적용했습니다.` });
    if (r.applied.length > 0) {
      const ul = box.createEl('ul', { cls: 'r2p-result-list' });
      for (const id of r.applied) ul.createEl('li', { text: titleOf(id) });
    }
    if (r.skipped.length > 0) {
      box.createDiv({ cls: 'r2p-hint', text: `건너뛴 항목 ${r.skipped.length}건` });
      const ul = box.createEl('ul', { cls: 'r2p-result-list' });
      for (const s of r.skipped) ul.createEl('li', { text: `${titleOf(s.id)} — ${s.reason}` });
    }
    for (const w of r.warnings) box.createDiv({ cls: 'r2p-hint r2p-change-disabled', text: w });
    const written = [...new Set(r.written)];
    if (written.length > 0) {
      const links = box.createDiv({ cls: 'r2p-result-links' });
      links.createSpan({ cls: 'r2p-hint', text: '바뀐 노트:' });
      for (const p of written) {
        const b = links.createEl('button', { cls: 'r2p-link-btn', text: noteNameFromPath(p), attr: { type: 'button' } });
        b.addEventListener('click', () => this.ctx.host.actions.openNoteFile(p));
      }
    }
  }
}
