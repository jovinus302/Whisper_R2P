import { Modal, type App } from 'obsidian';
import { formatClock } from '../logic/transcriptRows';
import { rowWithParts, type ReviewRow } from '../logic/qaSplit';
import { chooseSplit, type SplitModalInput } from './SplitBlockModal';

export interface ReviewResult {
  rows: ReviewRow[];
  /** true = "선택한 n건 나누기"; false = closed. */
  apply: boolean;
}

const cutText = (s: string, n: number): string => (Array.from(s).length > n ? `${Array.from(s).slice(0, n).join('').trimEnd()}…` : s);

class QaSplitReviewModal extends Modal {
  private settled = false;
  private rows: ReviewRow[];

  constructor(
    app: App,
    rows: ReviewRow[],
    private readonly editInput: (row: ReviewRow) => SplitModalInput,
    private readonly done: (v: ReviewResult) => void,
  ) {
    super(app);
    this.rows = rows;
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(`나누기 제안 ${this.rows.length}건`);
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createDiv({ cls: 'r2p-hint', text: '질문과 다른 사람의 답이 한 발언으로 붙어 있는 곳입니다. 나눌 곳만 선택하세요. 확실한 것만 미리 선택되어 있습니다.' });
    const list = contentEl.createDiv({ cls: 'r2p-split-list r2p-qa-list' });
    this.rows.forEach((row, i) => {
      const box = list.createDiv({ cls: 'r2p-qa-row' });
      const head = box.createEl('label', { cls: 'r2p-qa-head' });
      const cb = head.createEl('input', { type: 'checkbox' });
      cb.checked = row.checked;
      cb.addEventListener('change', () => {
        this.rows[i] = { ...row, checked: cb.checked };
        this.render();
      });
      head.createSpan({ cls: 'r2p-hint', text: `${formatClock(row.s.startSec)} · ${row.s.label}` });
      if (row.s.confidence !== 'high') head.createSpan({ cls: 'r2p-hint', text: '· 가능성 있음' });
      row.parts.forEach((p, j) => {
        const line = box.createDiv({ cls: 'r2p-qa-part' });
        line.createSpan({ cls: 'r2p-split-speaker', text: j === 0 ? row.s.label : p.speaker });
        line.createSpan({ text: ` ${cutText(p.lines.join(' '), 120)}` });
      });
      if (row.s.reason !== '') box.createDiv({ cls: 'r2p-hint', text: row.s.reason });
      const edit = box.createEl('button', { text: '직접 고치기…', cls: 'r2p-qa-edit' });
      edit.addEventListener('click', () => {
        void chooseSplit(this.app, this.editInput(row)).then((parts) => {
          if (parts) {
            this.rows[i] = rowWithParts(this.rows[i], parts);
            this.render();
          }
        });
      });
    });
    const bar = contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '닫기' }).addEventListener('click', () => this.finish(false));
    const n = this.rows.filter((r) => r.checked).length;
    const ok = bar.createEl('button', { text: `선택한 ${n}건 나누기`, cls: 'mod-cta' });
    ok.disabled = n === 0;
    ok.addEventListener('click', () => this.finish(true));
  }

  private finish(apply: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.done({ rows: this.rows, apply });
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.done({ rows: this.rows, apply: false });
    }
    this.contentEl.empty();
  }
}

/** Opens the review list; resolves when it is confirmed or closed. */
export function reviewSplits(app: App, rows: ReviewRow[], editInput: (row: ReviewRow) => SplitModalInput): Promise<ReviewResult> {
  return new Promise((resolve) => new QaSplitReviewModal(app, rows, editInput, resolve).open());
}
