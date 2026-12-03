import { Modal, Notice } from 'obsidian';
import { applyGlossaryBackfill, previewGlossaryBackfill, type BackfillItem } from '../../app/termFix';
import type { TermRule } from '../../glossary/rule';
import { defaultChecked } from '../logic/glossaryView';
import { noticeError, offerUndo } from '../util';
import type { ViewHost } from './types';

type Phase = 'scanning' | 'result' | 'applying';

class BackfillModal extends Modal {
  private phase: Phase = 'scanning';
  private items: BackfillItem[] = [];
  private checked = new Set<string>();
  private progress = { i: 0, n: 0 };
  private readonly signal = { cancelled: false };
  private disposed = false;

  constructor(
    private readonly host: ViewHost,
    private readonly rules: TermRule[],
  ) {
    super(host.app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('기존 회의에 적용');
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
      this.items = await previewGlossaryBackfill(
        this.host.buildDeps(),
        this.rules,
        (i, n) => {
          this.progress = { i, n };
          if (!this.disposed && this.phase === 'scanning') this.paintProgress();
        },
        this.signal,
      );
    } catch (e) {
      if (!this.disposed) {
        noticeError('기존 회의를 확인하지 못했습니다', e);
        this.close();
      }
      return;
    }
    if (this.disposed) return;
    this.checked = new Set(this.items.filter(defaultChecked).map((x) => x.path));
    this.phase = 'result';
    this.paint();
  }

  private progressEl: HTMLElement | null = null;

  private paintProgress(): void {
    this.progressEl?.setText(`회의 ${this.progress.i}/${this.progress.n} 확인 중…`);
  }

  private paint(): void {
    const c = this.contentEl;
    c.empty();
    this.progressEl = null;
    const list = c.createDiv({ cls: 'r2p-hint' });
    const shown = this.rules.slice(0, 3).map((r) => `${r.wrong} → ${r.right}`);
    list.setText(shown.join(' · ') + (this.rules.length > 3 ? ` 외 ${this.rules.length - 3}개` : ''));

    if (this.phase === 'scanning') {
      this.progressEl = c.createDiv({ cls: 'r2p-backfill-progress', attr: { 'aria-live': 'polite' } });
      this.paintProgress();
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
      return;
    }

    if (this.phase === 'applying') {
      this.progressEl = c.createDiv({ cls: 'r2p-backfill-progress', attr: { 'aria-live': 'polite' } });
      this.progressEl.setText(`회의 ${this.progress.i}/${this.progress.n} 고치는 중…`);
      return;
    }

    const fixable = this.items.filter((x) => x.skip === null);
    const total = fixable.reduce((s, x) => s + (x.preview?.total ?? 0), 0);
    if (fixable.length === 0) {
      c.createDiv({ cls: 'r2p-confirm-body', text: '고칠 곳이 있는 회의가 없습니다.' });
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      bar.createEl('button', { text: '닫기', cls: 'mod-cta' }).addEventListener('click', () => this.close());
      return;
    }

    c.createDiv({ cls: 'r2p-confirm-body', text: `${fixable.length}개 회의에서 ${total}곳을 찾았습니다.` });
    const rows = c.createDiv({ cls: 'r2p-pick-list' });
    for (const it of this.items) {
      const row = rows.createEl('label', { cls: ['r2p-backfill-row', ...(it.skip ? ['is-skipped'] : [])] });
      const cb = row.createEl('input', { type: 'checkbox' });
      cb.checked = this.checked.has(it.path);
      cb.disabled = it.skip !== null;
      cb.addEventListener('change', () => {
        if (cb.checked) this.checked.add(it.path);
        else this.checked.delete(it.path);
        this.paintApplyButton();
      });
      const body = row.createDiv({ cls: 'r2p-backfill-body' });
      const head = body.createDiv({ cls: 'r2p-backfill-head' });
      head.createSpan({ cls: 'r2p-backfill-title', text: it.title });
      if (it.reviewed) head.createSpan({ cls: 'r2p-pill is-muted', text: '검토 완료' });
      body.createDiv({ cls: 'r2p-hint', text: it.date });
      if (it.skip) body.createDiv({ cls: 'r2p-hint', text: it.skip });
      else if (it.preview) {
        const p = it.preview;
        body.createDiv({ cls: 'r2p-hint', text: `전사 ${p.transcript} · 요약 ${p.summary} · 프로젝트 ${p.project}${p.title !== null ? ' · 제목' : ''}` });
      }
    }

    const tools = c.createDiv({ cls: 'r2p-buttons' });
    tools.createEl('button', { text: '모두 선택' }).addEventListener('click', () => {
      this.checked = new Set(fixable.map((x) => x.path));
      this.paint();
    });
    tools.createEl('button', { text: '모두 해제' }).addEventListener('click', () => {
      this.checked.clear();
      this.paint();
    });
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '닫기' }).addEventListener('click', () => this.close());
    this.applyBtn = bar.createEl('button', { cls: 'mod-cta' });
    this.applyBtn.addEventListener('click', () => void this.apply());
    this.paintApplyButton();
  }

  private applyBtn: HTMLButtonElement | null = null;

  private paintApplyButton(): void {
    if (!this.applyBtn) return;
    this.applyBtn.setText(`선택한 ${this.checked.size}개 회의 고치기`);
    this.applyBtn.disabled = this.checked.size === 0;
  }

  private async apply(): Promise<void> {
    if (this.host.runner.writesVault()) {
      new Notice('회의를 처리하는 중입니다. 끝난 뒤 다시 시도해 주세요.');
      return;
    }
    const paths = this.items.filter((x) => this.checked.has(x.path) && x.skip === null).map((x) => x.path);
    if (paths.length === 0) return;
    this.phase = 'applying';
    this.progress = { i: 0, n: paths.length };
    this.paint();
    try {
      const r = await applyGlossaryBackfill(this.host.buildDeps(), paths, this.rules, (i, n) => {
        this.progress = { i, n };
        if (!this.disposed) this.progressEl?.setText(`회의 ${i}/${n} 고치는 중…`);
      });
      const title = (p: string): string => this.items.find((x) => x.path === p)?.title ?? p;
      this.close();
      offerUndo(this.host, r.undo, `회의 ${r.done.length}개를 고쳤습니다.`);
      if (r.failed.length > 0) {
        const lines = r.failed.slice(0, 3).map((f) => `${title(f.path)}: ${f.reason}`);
        new Notice(`회의 ${r.failed.length}개는 고치지 못했습니다: ${lines.join('; ')}`, 10000);
      }
    } catch (e) {
      noticeError('기존 회의에 적용하지 못했습니다', e);
      this.phase = 'result';
      if (!this.disposed) this.paint();
    }
  }
}

export function openBackfill(host: ViewHost, rules: TermRule[]): void {
  if (rules.length === 0) {
    new Notice('적용할 틀린 표기가 없습니다.');
    return;
  }
  new BackfillModal(host, rules).open();
}
