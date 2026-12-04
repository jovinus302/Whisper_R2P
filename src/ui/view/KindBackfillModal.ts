import { Modal, Notice } from 'obsidian';
import { applyKindBackfill, guessKindsWithLlm, previewKindBackfill, type KindBackfillItem } from '../../app/kindBackfill';
import { meetsKindConfidence } from '../../kinds/decide';
import { noticeError, offerUndo } from '../util';
import type { ViewHost } from './types';

type Phase = 'scanning' | 'result' | 'guessing' | 'applying';

/** Default checkbox: rule results checked; model results only when confident; undecided never. */
export function kindItemChecked(x: KindBackfillItem): boolean {
  if (x.proposal === null) return false;
  if (x.method === 'llm') return meetsKindConfidence(x.confidence);
  return true;
}

export function kindMethodLabel(x: KindBackfillItem): string {
  if (x.proposal === null) return `판단 못 함 · ${x.reason}`;
  if (x.method === 'llm') return `AI 판단${x.confidence ? ` (${x.confidence === 'high' ? '확신 높음' : x.confidence === 'medium' ? '확신 보통' : '확신 낮음'})` : ''} · ${x.reason}`;
  return `${x.currentKind ? `현재 ${x.currentKind}(자동) → ` : ''}규칙 · ${x.reason}`;
}

class KindBackfillModal extends Modal {
  private phase: Phase = 'scanning';
  private items: KindBackfillItem[] = [];
  private checked = new Set<string>();
  private progress = { i: 0, n: 0 };
  private signal = { cancelled: false };
  private disposed = false;
  private progressEl: HTMLElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;

  constructor(private readonly host: ViewHost) {
    super(host.app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('기존 회의 유형 채우기');
    this.paint();
    void this.scan();
  }

  onClose(): void {
    this.disposed = true;
    this.signal.cancelled = true;
    this.contentEl.empty();
  }

  private async scan(): Promise<void> {
    try {
      this.items = await previewKindBackfill(this.host.buildDeps(), this.signal, (i, n) => {
        this.progress = { i, n };
        if (!this.disposed && this.phase === 'scanning') this.paintProgress('확인');
      });
    } catch (e) {
      if (!this.disposed) {
        noticeError('기존 회의를 확인하지 못했습니다', e);
        this.close();
      }
      return;
    }
    if (this.disposed) return;
    this.checked = new Set(this.items.filter(kindItemChecked).map((x) => x.path));
    this.phase = 'result';
    this.paint();
  }

  private paintProgress(verb: string): void {
    this.progressEl?.setText(`회의 ${this.progress.i}/${this.progress.n} ${verb} 중…`);
  }

  private paint(): void {
    const c = this.contentEl;
    c.empty();
    this.progressEl = null;
    this.applyBtn = null;

    if (this.phase === 'scanning' || this.phase === 'guessing' || this.phase === 'applying') {
      this.progressEl = c.createDiv({ cls: 'r2p-backfill-progress', attr: { 'aria-live': 'polite' } });
      this.paintProgress(this.phase === 'scanning' ? '확인' : this.phase === 'guessing' ? 'AI 판단' : '적용');
      if (this.phase !== 'applying') {
        const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
        bar.createEl('button', { text: '취소' }).addEventListener('click', () => {
          if (this.phase === 'guessing') {
            // keeps what was decided so far; the rest stays undecided
            this.signal.cancelled = true;
            return;
          }
          this.close();
        });
      }
      return;
    }

    if (this.items.length === 0) {
      c.createDiv({ cls: 'r2p-confirm-body', text: '유형을 채울 회의가 없습니다. 모든 회의에 이미 유형이 있습니다.' });
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      bar.createEl('button', { text: '닫기', cls: 'mod-cta' }).addEventListener('click', () => this.close());
      return;
    }

    const decided = this.items.filter((x) => x.proposal !== null).length;
    const undecided = this.items.length - decided;
    const guessable = this.items.filter((x) => x.method === 'none' && x.proposal === null && x.summaryLines.length > 0).length;
    c.createDiv({ cls: 'r2p-confirm-body', text: `규칙으로 정한 회의 ${this.items.filter((x) => x.method === 'rule' || x.method === 'fallback-rule').length}개 · 판단하지 못한 회의 ${undecided}개` });
    const rows = c.createDiv({ cls: 'r2p-pick-list' });
    for (const it of this.items) {
      const row = rows.createEl('label', { cls: ['r2p-backfill-row', ...(it.proposal === null ? ['is-skipped'] : [])] });
      const cb = row.createEl('input', { type: 'checkbox' });
      cb.checked = this.checked.has(it.path);
      cb.disabled = it.proposal === null;
      cb.addEventListener('change', () => {
        if (cb.checked) this.checked.add(it.path);
        else this.checked.delete(it.path);
        this.paintApplyButton();
      });
      const body = row.createDiv({ cls: 'r2p-backfill-body' });
      const head = body.createDiv({ cls: 'r2p-backfill-head' });
      head.createSpan({ cls: 'r2p-backfill-title', text: it.title });
      head.createSpan({ cls: it.proposal === null ? 'r2p-pill is-muted' : 'r2p-pill is-accent r2p-kind-proposal', text: it.proposal ?? '미지정' });
      body.createDiv({ cls: 'r2p-hint', text: `${it.date} · ${kindMethodLabel(it)}` });
    }

    if (guessable > 0) {
      const ai = c.createDiv({ cls: 'r2p-buttons' });
      ai.createEl('button', { text: `AI로 나머지 판단 (${guessable}건)`, cls: 'r2p-kind-ai-btn' }).addEventListener('click', () => void this.guess());
      c.createDiv({ cls: 'r2p-hint', text: '회의마다 저장된 요약으로 짧은 요청 1번 (전사문은 보내지 않음)' });
    }
    const tools = c.createDiv({ cls: 'r2p-buttons' });
    tools.createEl('button', { text: '모두 선택' }).addEventListener('click', () => {
      this.checked = new Set(this.items.filter((x) => x.proposal !== null).map((x) => x.path));
      this.paint();
    });
    tools.createEl('button', { text: '모두 해제' }).addEventListener('click', () => {
      this.checked.clear();
      this.paint();
    });
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '닫기' }).addEventListener('click', () => this.close());
    this.applyBtn = bar.createEl('button', { cls: 'mod-cta r2p-kind-apply-btn' });
    this.applyBtn.addEventListener('click', () => void this.apply());
    this.paintApplyButton();
  }

  private paintApplyButton(): void {
    if (!this.applyBtn) return;
    this.applyBtn.setText(`선택한 ${this.checked.size}개 적용`);
    this.applyBtn.disabled = this.checked.size === 0;
  }

  private async guess(): Promise<void> {
    this.phase = 'guessing';
    this.signal = { cancelled: false };
    this.progress = { i: 0, n: this.items.filter((x) => x.method === 'none' && x.proposal === null && x.summaryLines.length > 0).length };
    this.paint();
    try {
      const next = await guessKindsWithLlm(this.host.buildDeps(), this.items, this.signal, (i, n) => {
        this.progress = { i, n };
        if (!this.disposed && this.phase === 'guessing') this.paintProgress('AI 판단');
      });
      if (this.disposed) return;
      // keep the user's earlier choices; newly decided items follow the default rule
      for (const x of next) {
        const before = this.items.find((o) => o.path === x.path);
        if (before && before.proposal === null && x.proposal !== null && kindItemChecked(x)) this.checked.add(x.path);
      }
      this.items = next;
    } catch (e) {
      if (!this.disposed) noticeError('AI 판단을 하지 못했습니다', e);
    }
    if (this.disposed) return;
    this.signal = { cancelled: false };
    this.phase = 'result';
    this.paint();
  }

  private async apply(): Promise<void> {
    if (this.host.runner.writesVault()) {
      new Notice('회의를 처리하는 중입니다. 끝난 뒤 다시 시도해 주세요.');
      return;
    }
    const picked = this.items.filter((x) => this.checked.has(x.path) && x.proposal !== null);
    if (picked.length === 0) return;
    this.phase = 'applying';
    this.progress = { i: 0, n: picked.length };
    this.paint();
    try {
      const r = await applyKindBackfill(this.host.buildDeps(), picked, (i, n) => {
        this.progress = { i, n };
        if (!this.disposed) this.paintProgress('적용');
      });
      this.close();
      offerUndo(this.host, r.undo, `유형 ${r.written.length}개를 채웠습니다.`);
      if (r.skipped > 0) new Notice(`회의 ${r.skipped}개는 그 사이 유형이 생겼거나 읽지 못해 건너뛰었습니다.`, 8000);
    } catch (e) {
      noticeError('유형을 채우지 못했습니다', e);
      this.phase = 'result';
      if (!this.disposed) this.paint();
    }
  }
}

export function openKindBackfill(host: ViewHost): void {
  new KindBackfillModal(host).open();
}
