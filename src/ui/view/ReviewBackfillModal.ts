import { Modal, Notice } from 'obsidian';
import { myProjectsOf, previewReviewBackfill, runReviewBackfill, type ReviewBackfillItem } from '../../app/review';
import { projectLabel } from '../../review/model';
import { backfillCostText, backfillDefaults } from '../logic/radarView';
import { noticeError, offerUndo } from '../util';
import type { ViewHost } from './types';

type Phase = 'scanning' | 'result' | 'running';

/** "기존 회의에서 리뷰 신호 추출": pick meetings, run the review stage over them (oldest first), one undo for all. */
class ReviewBackfillModal extends Modal {
  private phase: Phase = 'scanning';
  private items: ReviewBackfillItem[] = [];
  private checked = new Set<string>();
  private progress = { i: 0, n: 0 };
  /** Closing the modal (or 중지) stops after the meeting in progress; what is done stays (and is undoable). */
  private readonly signal = { cancelled: false };
  private disposed = false;
  private progressEl: HTMLElement | null = null;
  private runBtn: HTMLButtonElement | null = null;
  private costEl: HTMLElement | null = null;
  private myProjectCount = 0;

  constructor(
    private readonly host: ViewHost,
    private readonly onDone?: () => void,
  ) {
    super(host.app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('기존 회의에서 리뷰 신호 추출');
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
      this.myProjectCount = (await myProjectsOf(this.host.buildDeps())).length;
      this.items = await previewReviewBackfill(
        this.host.buildDeps(),
        (i, n) => {
          this.progress = { i, n };
          if (!this.disposed && this.phase === 'scanning') this.progressEl?.setText(`회의 ${i}/${n} 확인 중…`);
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
    this.checked = backfillDefaults(this.items);
    this.phase = 'result';
    this.paint();
  }

  private paint(): void {
    const c = this.contentEl;
    c.empty();
    this.progressEl = null;
    this.runBtn = null;
    this.costEl = null;
    c.createDiv({
      cls: 'r2p-hint',
      text: '회의 정리본과 전사에서 리뷰어의 지적·질문·평가 기준을 뽑아 Intelligence 폴더에 모읍니다. 회의 노트는 바꾸지 않습니다.',
    });

    if (this.phase === 'scanning') {
      this.progressEl = c.createDiv({ cls: 'r2p-backfill-progress', attr: { 'aria-live': 'polite' } });
      this.progressEl.setText('회의 목록 확인 중…');
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
      return;
    }

    if (this.phase === 'running') {
      this.progressEl = c.createDiv({ cls: 'r2p-backfill-progress', attr: { 'aria-live': 'polite' } });
      this.paintRunProgress();
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      const stop = bar.createEl('button', { text: this.signal.cancelled ? '중지하는 중…' : '중지' });
      stop.disabled = this.signal.cancelled;
      stop.addEventListener('click', () => {
        this.signal.cancelled = true;
        stop.setText('중지하는 중…');
        stop.disabled = true;
      });
      return;
    }

    const usable = this.items.filter((x) => x.skip === null);
    if (usable.length === 0) {
      c.createDiv({ cls: 'r2p-confirm-body', text: '리뷰 신호를 뽑을 수 있는 회의가 없습니다.' });
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      bar.createEl('button', { text: '닫기', cls: 'mod-cta' }).addEventListener('click', () => this.close());
      return;
    }

    const already = usable.filter((x) => x.hasSignals).length;
    c.createDiv({
      cls: 'r2p-confirm-body',
      text: `회의 ${usable.length}개${already > 0 ? ` (이미 추출한 회의 ${already}개는 기본으로 빠져 있고, 고르면 다시 추출합니다)` : ''}`,
    });
    const rows = c.createDiv({ cls: 'r2p-pick-list' });
    for (const it of this.items) {
      const row = rows.createEl('label', { cls: ['r2p-backfill-row', ...(it.skip ? ['is-skipped'] : [])] });
      const cb = row.createEl('input', { type: 'checkbox' });
      cb.checked = this.checked.has(it.path);
      cb.disabled = it.skip !== null;
      cb.addEventListener('change', () => {
        if (cb.checked) this.checked.add(it.path);
        else this.checked.delete(it.path);
        this.paintRunButton();
      });
      const body = row.createDiv({ cls: 'r2p-backfill-body' });
      const head = body.createDiv({ cls: 'r2p-backfill-head' });
      head.createSpan({ cls: 'r2p-backfill-title', text: it.title });
      if (it.hasSignals) head.createSpan({ cls: 'r2p-pill is-muted', text: '추출함' });
      body.createDiv({ cls: 'r2p-hint', text: `${it.date} · ${projectLabel(it.project)}` });
      if (it.skip) body.createDiv({ cls: 'r2p-hint', text: it.skip });
    }

    const tools = c.createDiv({ cls: 'r2p-buttons' });
    tools.createEl('button', { text: '모두 선택' }).addEventListener('click', () => {
      this.checked = new Set(usable.map((x) => x.path));
      this.paint();
    });
    tools.createEl('button', { text: '모두 해제' }).addEventListener('click', () => {
      this.checked.clear();
      this.paint();
    });
    this.costEl = c.createDiv({ cls: 'r2p-hint' });
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '닫기' }).addEventListener('click', () => this.close());
    this.runBtn = bar.createEl('button', { cls: 'mod-cta' });
    this.runBtn.addEventListener('click', () => void this.run());
    this.paintRunButton();
  }

  private paintRunProgress(): void {
    const { i, n } = this.progress;
    this.progressEl?.setText(`회의 ${i}/${n} 분석 중… (회의마다 모델을 부르므로 시간이 걸립니다. 창을 닫으면 지금 회의까지만 하고 멈춥니다)`);
  }

  private paintRunButton(): void {
    const n = this.checked.size;
    this.costEl?.setText(backfillCostText(n, this.myProjectCount));
    if (!this.runBtn) return;
    this.runBtn.setText(`선택한 ${n}개 회의 분석`);
    this.runBtn.disabled = n === 0;
  }

  private async run(): Promise<void> {
    if (this.host.runner.writesVault()) {
      new Notice('회의를 처리하는 중입니다. 끝난 뒤 다시 시도해 주세요.');
      return;
    }
    const paths = this.items.filter((x) => this.checked.has(x.path) && x.skip === null).map((x) => x.path);
    if (paths.length === 0) return;
    this.phase = 'running';
    this.progress = { i: 0, n: paths.length };
    this.paint();
    try {
      const r = await runReviewBackfill(
        this.host.buildDeps(),
        paths,
        (i, n) => {
          this.progress = { i, n };
          if (!this.disposed) this.paintRunProgress();
        },
        this.signal,
      );
      const title = (p: string): string => this.items.find((x) => x.path === p)?.title ?? p;
      if (!this.disposed) this.close();
      const stopped = r.done.length + r.failed.length < paths.length ? ' (중간에 멈춤)' : '';
      offerUndo(this.host, r.undo, `회의 ${r.done.length}개에서 리뷰 신호 ${r.signals}개를 뽑았습니다${r.insights > 0 ? `, 레이더 시사점 ${r.insights}개` : ''}${stopped}.`);
      if (r.failed.length > 0) {
        const lines = r.failed.slice(0, 3).map((f) => `${title(f.path)}: ${f.reason}`);
        new Notice(`회의 ${r.failed.length}개는 분석하지 못했습니다: ${lines.join('; ')}`, 10000);
      }
      this.onDone?.();
    } catch (e) {
      noticeError('리뷰 신호를 추출하지 못했습니다', e);
      this.phase = 'result';
      this.signal.cancelled = false;
      if (!this.disposed) this.paint();
      this.onDone?.();
    }
  }
}

export function openReviewBackfill(host: ViewHost, onDone?: () => void): void {
  new ReviewBackfillModal(host, onDone).open();
}
