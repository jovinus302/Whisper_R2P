import { MarkdownRenderer, Notice, setIcon } from 'obsidian';
import type { MeetingDetail } from '../../../app/meetingReadModel';
import { buildClipboardText } from '../../../share';
import type { AnalysisEntry } from '../../../vault';
import { keysReady } from '../../logic/hubActions';
import type { FlowEvent, PasteSource } from '../../logic/flowStore';
import { savedItemTitle, originText } from '../../logic/qa';
import {
  REQUEST_PRESETS,
  TOO_LONG_HINT,
  clearPending,
  composePrompt,
  formatChars,
  isOwnPrompt,
  isTooLong,
  makePending,
  minutesAgo,
  pendingFor,
  sendKinds,
  upsertPending,
  type PendingRoundTrip,
  type SendKindId,
} from '../../logic/roundTrip';
import { selectionForGpt } from '../../logic/transcriptRows';
import { LOCAL_KEYS, loadLocal, saveLocal } from '../../localState';
import { readClipboard, writeClipboard } from '../../util';
import { AdviceView } from '../AdviceView';
import { confirmModal } from '../../ConfirmModal';
import { textButton } from '../dom';
import type { ScreenContext } from '../types';

export interface GptTabHooks {
  getSelection(): number[];
  /** About to write a note (suppresses the file-change reload). */
  onWrite(): void;
  /** Saved analyses changed: reload the detail. */
  reload(): void;
  /** Switch to another tab (e.g. 질문). */
  gotoTab(tab: 'ask'): void;
}

const KIND_LABEL: Record<PendingRoundTrip['kind'], string> = {
  summary: '정리본',
  'summary+context': '정리본 + 프로젝트 맥락',
  transcript: '전사 전문',
  'transcript-range': '전사 일부',
  'transcript-speakers': '전사 일부',
  selection: '선택한 발언',
};

const SOURCES: { id: PasteSource; label: string }[] = [
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'claude', label: 'Claude' },
  { id: 'other', label: '기타' },
];

/** GPT tab: the round trip as one flow: 1 send, 2 paste the answer, 3 review and apply, plus the saved analyses. */
export class GptTab {
  private root!: HTMLElement;
  private kindsEl!: HTMLElement;
  private sizeEl!: HTMLElement;
  private pendingEl!: HTMLElement;
  private copyBtn!: HTMLButtonElement;
  private copyStatus!: HTMLElement;
  private fallbackEl!: HTMLElement;
  private requestEl!: HTMLTextAreaElement;
  private pasteCard!: HTMLElement;
  private pasteArea!: HTMLTextAreaElement;
  private pasteWarn!: HTMLElement;
  private saveBtn!: HTMLButtonElement;
  private stepBadges: HTMLElement[] = [];
  private adviceHost!: HTMLElement;
  private adviceHint!: HTMLElement;
  private keyBanner!: HTMLElement;
  private savedEl!: HTMLElement;
  private advice: AdviceView | null = null;
  private unsubscribe: (() => void) | null = null;
  private kind: SendKindId = 'summary';
  private readonly texts = new Map<string, string>();
  private selection: number[] = [];
  private copied = false;
  private disposed = false;
  private copyTimer: number | null = null;

  constructor(
    private readonly ctx: ScreenContext,
    private readonly detail: MeetingDetail,
    private readonly hooks: GptTabHooks,
  ) {}

  private get path(): string {
    return this.detail.doc.path;
  }
  private get flows() {
    return this.ctx.host.flows;
  }

  // ---------------------------------------------------------------- render

  render(el: HTMLElement): void {
    this.root = el;
    el.empty();
    el.addClass('r2p-gpt');
    const d = this.flows.get(this.path).draft;
    const k = sendKinds({ hasProject: this.detail.project !== null, hasTranscript: this.detail.transcript !== null, selectionCount: 0 });
    this.kind = (k.find((x) => x.id === d.kind)?.id ?? 'summary') as SendKindId;

    this.keyBanner = el.createDiv({ cls: 'r2p-banner' });
    this.renderKeyBanner();

    this.buildSend(el);
    this.buildPaste(el);
    this.buildReview(el);
    this.savedEl = el.createDiv({ cls: 'r2p-section r2p-saved-section' });
    this.renderSaved();

    this.unsubscribe = this.flows.subscribe(this.path, (e) => this.onFlow(e));
    this.refreshSelection();
    this.updateSteps();
    this.advice?.render();
  }

  private renderKeyBanner(): void {
    const b = this.keyBanner;
    b.empty();
    const keys = keysReady(this.ctx.host.settings);
    b.toggleClass('r2p-hidden', keys.llm);
    if (keys.llm) return;
    b.createSpan({ text: '복사는 지금도 되지만, 답변 분석에는 먼저 API 키 설정이 필요합니다.' });
    textButton(b, '설정 열기', () => this.ctx.host.actions.openSettings());
  }

  private stepCard(parent: HTMLElement, n: number, title: string, sub: string): HTMLElement {
    const card = parent.createDiv({ cls: 'r2p-card r2p-step', attr: { 'data-step': String(n) } });
    const head = card.createDiv({ cls: 'r2p-step-head' });
    this.stepBadges[n - 1] = head.createSpan({ cls: 'r2p-step-num', text: String(n) });
    const t = head.createDiv({ cls: 'r2p-step-titles' });
    t.createDiv({ cls: 'r2p-step-title', text: title });
    t.createDiv({ cls: 'r2p-hint', text: sub });
    return card.createDiv({ cls: 'r2p-step-body' });
  }

  // ---------------------------------------------------------------- step 1: send

  private buildSend(el: HTMLElement): void {
    const body = this.stepCard(el, 1, '보내기', '보낼 내용을 고르고 복사해서 ChatGPT에 붙여넣으세요.');
    this.kindsEl = body.createDiv({ cls: 'r2p-kind-cards', attr: { role: 'radiogroup', 'aria-label': '보낼 내용' } });
    this.sizeEl = body.createDiv({ cls: 'r2p-hint r2p-size' });
    this.pendingEl = body.createDiv({ cls: 'r2p-pending' });

    const f = body.createDiv({ cls: 'r2p-field' });
    f.createEl('label', { text: '요청 (선택)' });
    this.requestEl = f.createEl('textarea', {
      cls: 'r2p-textarea',
      attr: { rows: '3', placeholder: '예: 이 회의에서 놓친 결정이나 액션이 있는지 찾아줘' },
    });
    this.requestEl.value = this.flows.get(this.path).draft.request;
    this.requestEl.addEventListener('input', () => this.flows.setDraft(this.path, { request: this.requestEl.value }));
    const presets = f.createDiv({ cls: 'r2p-presets' });
    for (const p of REQUEST_PRESETS) {
      const b = textButton(presets, p.label, () => {
        this.requestEl.value = p.text;
        this.flows.setDraft(this.path, { request: p.text });
      });
      b.addClass('r2p-chip');
    }

    const bar = body.createDiv({ cls: 'r2p-step-actions' });
    this.copyBtn = textButton(bar, '복사하기', () => void this.copy(), { cta: true, icon: 'copy' });
    this.copyStatus = body.createDiv({ cls: 'r2p-copy-status', attr: { role: 'status' } });
    this.fallbackEl = body.createDiv({ cls: 'r2p-fallback r2p-hidden' });
    this.renderKinds();
    this.renderPending();
  }

  /** Called when the tab is shown again: the selection in the transcript tab may have changed. */
  refreshSelection(): void {
    const sel = this.hooks.getSelection();
    const changed = sel.length !== this.selection.length || sel.some((v, i) => v !== this.selection[i]);
    this.selection = sel;
    if (changed) {
      this.texts.delete('selection');
      if (sel.length === 0 && this.kind === 'selection') this.kind = 'summary';
    }
    this.renderKinds();
  }

  private textFor(kind: SendKindId): string {
    const cached = this.texts.get(kind);
    if (cached !== undefined) return cached;
    const d = this.detail;
    let text: string;
    if (kind === 'selection') {
      text = d.transcript ? selectionForGpt(d.doc, d.transcript, this.selection) : '';
    } else {
      text = buildClipboardText({ kind }, { meeting: d.doc, transcript: d.transcript, project: d.project });
    }
    this.texts.set(kind, text);
    return text;
  }

  private renderKinds(): void {
    const kinds = sendKinds({
      hasProject: this.detail.project !== null,
      hasTranscript: this.detail.transcript !== null,
      selectionCount: this.selection.length,
    });
    const el = this.kindsEl;
    el.empty();
    for (const k of kinds) {
      const on = k.id === this.kind;
      const b = el.createEl('button', {
        cls: on ? 'r2p-kind-card is-selected' : 'r2p-kind-card',
        attr: { type: 'button', role: 'radio', 'aria-checked': String(on) },
      });
      b.createSpan({ cls: 'r2p-kind-label', text: k.label });
      const size = k.id === 'transcript' && !this.texts.has('transcript') && !on ? '탭하면 길이 계산' : formatChars(this.textFor(k.id).length);
      b.createSpan({ cls: 'r2p-kind-size', text: size });
      b.createSpan({ cls: 'r2p-kind-desc', text: k.desc });
      b.addEventListener('click', () => {
        this.kind = k.id;
        this.flows.setDraft(this.path, { kind: k.id });
        this.renderKinds();
      });
    }
    const chars = this.textFor(this.kind).length;
    const long = isTooLong(chars, this.ctx.host.settings.maxPromptChars);
    this.sizeEl.setText(long ? TOO_LONG_HINT : `${formatChars(chars)}를 복사합니다.`);
    this.sizeEl.toggleClass('r2p-size-warn', long);
  }

  private renderPending(): void {
    const el = this.pendingEl;
    el.empty();
    const p = this.pending();
    if (!p) return;
    const m = minutesAgo(p.copiedAt, Date.now());
    el.createDiv({
      cls: 'r2p-pending-box',
      text: `${m}분 전에 ${KIND_LABEL[p.kind]}을(를) 보냈습니다. 답변을 받으면 아래에 붙여넣으세요.`,
    });
  }

  private pending(): PendingRoundTrip | null {
    return pendingFor(loadLocal<PendingRoundTrip[]>(this.ctx.host.app, LOCAL_KEYS.roundTrip, []), this.path, Date.now());
  }

  private async copy(): Promise<void> {
    const text = composePrompt(this.textFor(this.kind), this.requestEl.value);
    const ok = await writeClipboard(text);
    this.fallbackEl.empty();
    this.fallbackEl.addClass('r2p-hidden');
    if (!ok) {
      this.copyStatus.setText('클립보드에 복사하지 못했습니다. 아래 내용을 길게 눌러 직접 복사해 주세요.');
      this.copyStatus.addClass('is-error');
      this.fallbackEl.removeClass('r2p-hidden');
      const ta = this.fallbackEl.createEl('textarea', { cls: 'r2p-textarea', attr: { rows: '8', readonly: 'true' } });
      ta.value = text;
      return;
    }
    this.copyStatus.removeClass('is-error');
    const list = loadLocal<PendingRoundTrip[]>(this.ctx.host.app, LOCAL_KEYS.roundTrip, []);
    saveLocal(this.ctx.host.app, LOCAL_KEYS.roundTrip, upsertPending(list, makePending(this.path, this.kind === 'selection' ? 'selection' : this.kind, this.requestEl.value.trim(), text, Date.now())));
    this.copied = true;
    this.copyStatus.empty();
    this.copyStatus.createSpan({ text: `복사했습니다 (${text.length.toLocaleString('en-US')}자). ChatGPT에 붙여넣고 답변을 받아 오세요.` });
    const row = this.copyStatus.createDiv({ cls: 'r2p-step-actions' });
    textButton(row, 'ChatGPT 열기', () => window.open('https://chatgpt.com/', '_blank'), { icon: 'external-link' });
    textButton(row, '답변 붙여넣기로', () => this.focusPaste(), { icon: 'arrow-down', cls: 'mod-cta' });
    this.copyBtn.empty();
    setIcon(this.copyBtn.createSpan({ cls: 'r2p-btn-icon' }), 'check');
    this.copyBtn.createSpan({ text: '복사됨' });
    if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
    this.copyTimer = window.setTimeout(() => {
      if (this.disposed) return;
      this.copyBtn.empty();
      setIcon(this.copyBtn.createSpan({ cls: 'r2p-btn-icon' }), 'copy');
      this.copyBtn.createSpan({ text: '다시 복사' });
    }, 2500);
    this.renderPending();
    this.updateSteps();
  }

  private focusPaste(): void {
    this.pasteCard.scrollIntoView({ block: 'start', behavior: 'smooth' });
    this.pasteArea.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------- step 2: paste

  private buildPaste(el: HTMLElement): void {
    const body = this.stepCard(el, 2, '답변 붙여넣기', 'ChatGPT의 답변을 복사한 뒤 아래 버튼을 누르거나 입력란에 직접 붙여넣으세요.');
    this.pasteCard = body.parentElement ?? body;
    const d = this.flows.get(this.path).draft;
    const row = body.createDiv({ cls: 'r2p-step-actions' });
    textButton(row, '클립보드에서 붙여넣기', () => void this.pasteFromClipboard(), { icon: 'clipboard-paste' });
    this.pasteArea = body.createEl('textarea', {
      cls: 'r2p-textarea r2p-paste-area',
      attr: { rows: '8', placeholder: 'ChatGPT 답변을 복사한 뒤 위 버튼을 누르거나, 여기에 길게 눌러 붙여넣으세요', 'aria-label': 'GPT 답변' },
    });
    this.pasteArea.value = d.text;
    this.pasteArea.addEventListener('input', () => {
      this.flows.setDraft(this.path, { text: this.pasteArea.value });
      this.updatePasteState();
    });
    this.pasteWarn = body.createDiv({ cls: 'r2p-paste-warn r2p-hidden', attr: { role: 'alert' } });

    const src = body.createDiv({ cls: 'r2p-field' });
    src.createEl('label', { text: '출처' });
    const seg = src.createDiv({ cls: 'r2p-segmented', attr: { role: 'radiogroup' } });
    const paint = (): void => {
      seg.empty();
      for (const s of SOURCES) {
        const on = this.flows.get(this.path).draft.source === s.id;
        const b = seg.createEl('button', { cls: on ? 'is-selected' : '', text: s.label, attr: { type: 'button', role: 'radio', 'aria-checked': String(on) } });
        b.addEventListener('click', () => {
          this.flows.setDraft(this.path, { source: s.id });
          paint();
        });
      }
    };
    paint();
    const q = body.createDiv({ cls: 'r2p-field' });
    q.createEl('label', { text: '물어본 내용 (선택)' });
    const qi = q.createEl('input', { type: 'text', attr: { placeholder: 'ChatGPT에 물어본 내용' } });
    qi.value = d.question || this.pending()?.request || '';
    this.flows.setDraft(this.path, { question: qi.value });
    qi.addEventListener('input', () => this.flows.setDraft(this.path, { question: qi.value }));

    const bar = body.createDiv({ cls: 'r2p-step-actions' });
    this.saveBtn = textButton(bar, '저장하고 조언 받기', () => this.save(), { cta: true, icon: 'sparkles' });
    this.updatePasteState();
  }

  private async pasteFromClipboard(): Promise<void> {
    const t = await readClipboard();
    if (t === null) {
      new Notice('클립보드를 읽지 못했습니다. 입력란에 직접 붙여넣어 주세요.');
      this.pasteArea.focus();
      return;
    }
    this.pasteArea.value = t;
    this.flows.setDraft(this.path, { text: t });
    this.updatePasteState();
    this.pasteArea.scrollTop = 0;
  }

  private updatePasteState(): void {
    const text = this.pasteArea.value;
    const own = text.trim() !== '' && isOwnPrompt(text, this.pending());
    this.pasteWarn.toggleClass('r2p-hidden', !own);
    this.pasteWarn.setText(own ? '방금 복사한 내용과 같습니다. ChatGPT의 답변을 복사한 뒤 다시 붙여넣어 주세요.' : '');
    const running = this.flows.get(this.path).advice.phase === 'running';
    this.saveBtn.disabled = text.trim() === '' || own || running;
  }

  private save(): void {
    const s = this.flows.get(this.path);
    if (s.draft.text.trim() === '') return;
    if (!this.ctx.host.actions.ensureKeys('llm')) return;
    this.hooks.onWrite();
    this.flows.startPaste(this.path);
  }

  // ---------------------------------------------------------------- step 3: review

  private buildReview(el: HTMLElement): void {
    const body = this.stepCard(el, 3, '검토·적용', 'AI가 제안한 변경을 확인하고, 승인한 것만 노트에 적용합니다.');
    this.adviceHint = body.createDiv({ cls: 'r2p-hint r2p-step3-hint', text: '답변을 저장하면 이곳에 제안이 표시됩니다.' });
    this.adviceHost = body.createDiv({ cls: 'r2p-advice' });
    this.advice = new AdviceView(this.ctx, this.adviceHost, this.path, (id) => this.titleOf(id));
  }

  private titleOf(id: string): string {
    const a = this.detail.saved.find((x) => x.id === id) ?? this.detail.qa.find((x) => x.id === id);
    return a ? savedItemTitle(a) : id;
  }

  private isQaAnalysis(id: string | null): boolean {
    return id !== null && this.detail.qa.some((x) => x.id === id);
  }

  private onFlow(e: FlowEvent): void {
    if (this.disposed) return;
    if (e === 'saved') {
      this.copied = false;
      saveLocal(this.ctx.host.app, LOCAL_KEYS.roundTrip, clearPending(loadLocal<PendingRoundTrip[]>(this.ctx.host.app, LOCAL_KEYS.roundTrip, []), this.path));
      this.hooks.onWrite();
      this.pasteArea.value = '';
      this.hooks.reload();
    }
    if (e === 'applied') {
      this.hooks.onWrite();
      this.hooks.reload();
    }
    if (e === 'check') {
      this.advice?.handle(e);
      return;
    }
    const slot = this.flows.get(this.path).advice;
    const aid = slot.phase === 'idle' ? null : slot.analysisId;
    if (this.isQaAnalysis(aid)) {
      this.adviceHost.empty();
      this.adviceHint.setText('질문 탭에서 요청한 분석입니다.');
      this.adviceHint.empty();
      textButton(this.adviceHint, '질문 탭에서 보기', () => this.hooks.gotoTab('ask'));
    } else {
      this.adviceHint.setText(slot.phase === 'idle' ? '답변을 저장하면 이곳에 제안이 표시됩니다.' : '');
      this.advice?.handle(e);
    }
    this.updateSteps();
    this.updatePasteState();
  }

  private updateSteps(): void {
    const slot = this.flows.get(this.path).advice;
    const cur = slot.phase === 'idle' ? (this.copied || this.pasteArea?.value.trim() ? 2 : 1) : 3;
    this.stepBadges.forEach((b, i) => {
      b.toggleClass('is-current', i + 1 === cur);
      b.toggleClass('is-done', i + 1 < cur);
    });
  }

  // ---------------------------------------------------------------- saved analyses

  /** Re-draws the list of saved analyses (the detail passed to this tab is the source). */
  private renderSaved(): void {
    const el = this.savedEl;
    el.empty();
    const head = el.createDiv({ cls: 'r2p-section-title' });
    head.createSpan({ text: `저장된 추가 분석 ${this.detail.saved.length}` });
    if (this.detail.saved.length === 0) {
      el.createDiv({ cls: 'r2p-hint', text: '저장된 추가 분석이 없습니다. GPT 답변을 붙여넣으면 여기에 쌓입니다.' });
      return;
    }
    const list = el.createDiv({ cls: 'r2p-saved-list' });
    for (const a of this.detail.saved) this.renderSavedItem(list, a);
  }

  private renderSavedItem(list: HTMLElement, a: AnalysisEntry): void {
    const item = list.createDiv({ cls: 'r2p-saved' });
    const head = item.createDiv({ cls: 'r2p-saved-head', attr: { role: 'button', tabindex: '0', 'aria-expanded': 'false' } });
    const icon = head.createSpan({ cls: 'r2p-saved-chevron' });
    setIcon(icon, 'chevron-right');
    const titles = head.createDiv({ cls: 'r2p-saved-titles' });
    titles.createDiv({ cls: 'r2p-saved-title', text: savedItemTitle(a) });
    titles.createDiv({ cls: 'r2p-hint', text: `${originText(a)} · ${a.date.replace('T', ' ').slice(0, 16)}` });
    const body = item.createDiv({ cls: 'r2p-saved-body r2p-hidden' });
    let loaded = false;
    const toggle = (): void => {
      const open = body.hasClass('r2p-hidden');
      body.toggleClass('r2p-hidden', !open);
      head.setAttr('aria-expanded', String(open));
      icon.empty();
      setIcon(icon, open ? 'chevron-down' : 'chevron-right');
      if (open && !loaded) {
        loaded = true;
        const md = body.createDiv({ cls: 'r2p-md markdown-rendered r2p-saved-md' });
        void MarkdownRenderer.render(this.ctx.host.app, a.text, md, this.path, this.ctx.component);
        const bar = body.createDiv({ cls: 'r2p-step-actions' });
        textButton(bar, '반영 제안 받기', () => void this.adviseSaved(a), { cta: true, icon: 'sparkles' });
        textButton(bar, '복사', () => void writeClipboard(a.text).then((ok) => new Notice(ok ? '복사했습니다.' : '복사하지 못했습니다.')), { icon: 'copy' });
      }
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle();
      }
    });
  }

  private async adviseSaved(a: AnalysisEntry): Promise<void> {
    if (!this.ctx.host.actions.ensureKeys('llm')) return;
    const slot = this.flows.get(this.path).advice;
    if (slot.phase === 'running') {
      new Notice('이미 분석 중인 요청이 있습니다. 끝난 뒤 다시 시도해 주세요.');
      return;
    }
    if (slot.phase === 'ready' && !slot.result && slot.checked.size > 0) {
      const ok = await confirmModal(this.ctx.host.app, {
        title: '검토 중인 제안이 있습니다',
        body: '지금 검토 중인 제안을 닫고 다른 분석을 볼까요? 승인 표시는 사라집니다.',
        ok: '닫고 보기',
        cancel: '취소',
      });
      if (!ok) return;
    }
    this.root.querySelector('.r2p-step[data-step="3"]')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    this.flows.startAdvise(this.path, a.id);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.advice?.dispose();
    if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
  }
}
