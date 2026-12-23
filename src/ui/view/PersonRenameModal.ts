import { Modal, Notice } from 'obsidian';
import {
  applyPersonRename,
  previewPersonRename,
  validatePersonName,
  type PersonRenamePreview,
} from '../../app/people';
import { kindChangeLine, peopleNoteLine, renameDoneText, renamePreviewLine } from '../logic/people';
import { noticeError, offerUndo } from '../util';
import { pill } from './dom';
import type { ViewHost } from './types';

type Phase = 'input' | 'scanning' | 'preview' | 'applying';

class PersonRenameModal extends Modal {
  private phase: Phase = 'input';
  private preview: PersonRenamePreview | null = null;
  private to: string;
  private remember = false;
  private progress = { i: 0, n: 0 };
  private progressEl: HTMLElement | null = null;
  private signal = { cancelled: false };
  private disposed = false;

  constructor(
    private readonly host: ViewHost,
    private readonly o: { from: string; others: string[]; onDone: () => void },
  ) {
    super(host.app);
    this.to = o.from;
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(`‘${this.o.from}’ 이름 바꾸기`);
    this.paint();
  }

  onClose(): void {
    this.disposed = true;
    this.signal.cancelled = true;
    this.contentEl.empty();
  }

  private skipFn = (path: string): string | null => (this.host.runner.targets(path) ? '지금 처리 중인 회의입니다' : null);

  private paint(): void {
    const c = this.contentEl;
    c.empty();
    this.progressEl = null;

    if (this.phase === 'scanning' || this.phase === 'applying') {
      this.progressEl = c.createDiv({ cls: 'r2p-backfill-progress', attr: { 'aria-live': 'polite' } });
      this.paintProgress();
      if (this.phase === 'scanning') {
        const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
        bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
      }
      return;
    }

    if (this.phase === 'input' || !this.preview) {
      c.createDiv({ cls: 'r2p-confirm-body', text: '모든 회의의 화자·참석자 이름을 새 이름으로 바꿉니다.' });
      const input = c.createEl('input', { type: 'text', cls: 'r2p-prompt-input' });
      input.value = this.to;
      const id = `r2p-people-${Math.random().toString(36).slice(2, 8)}`;
      input.setAttribute('list', id);
      const list = c.createEl('datalist', { attr: { id } });
      for (const n of this.o.others) list.createEl('option', { attr: { value: n } });
      const err = c.createDiv({ cls: 'r2p-hint' });
      const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
      bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
      const next = bar.createEl('button', { text: '미리 보기', cls: 'mod-cta' });
      const check = (): { name: string } | null => {
        const v = validatePersonName(input.value);
        if ('error' in v) {
          err.setText(input.value === this.o.from ? '' : v.error);
          return null;
        }
        err.setText('');
        return v.name === this.o.from ? null : v;
      };
      input.addEventListener('input', () => {
        this.to = input.value;
        next.disabled = check() === null;
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !next.disabled) next.click();
      });
      next.disabled = check() === null;
      next.addEventListener('click', () => {
        const v = check();
        if (v) void this.scan(v.name);
      });
      return;
    }

    const p = this.preview;
    const fixable = p.items.filter((x) => x.skip === null);
    c.createDiv({
      cls: 'r2p-confirm-body',
      text:
        fixable.length === 0
          ? '이 이름을 쓰는 회의가 없습니다. 인물 노트만 정리합니다.'
          : `‘${p.from}’ → ‘${p.to}’: 회의 ${fixable.length}개를 바꿉니다.`,
    });
    const rows = c.createDiv({ cls: 'r2p-pick-list' });
    for (const it of p.items) {
      const row = rows.createDiv({ cls: ['r2p-backfill-row', ...(it.skip ? ['is-skipped'] : [])] });
      const body = row.createDiv({ cls: 'r2p-backfill-body' });
      const head = body.createDiv({ cls: 'r2p-backfill-head' });
      head.createSpan({ cls: 'r2p-backfill-title', text: it.title });
      if (it.reviewed) pill(head, '검토 완료', 'muted');
      body.createDiv({ cls: 'r2p-hint', text: `${it.date} — ${renamePreviewLine(it)}` });
    }
    const line = peopleNoteLine(p);
    if (line) c.createDiv({ cls: 'r2p-hint', text: line });
    const kindLine = kindChangeLine(p);
    if (kindLine) c.createDiv({ cls: 'r2p-hint', text: kindLine });
    const label = c.createEl('label', { cls: 'r2p-hint' });
    const cb = label.createEl('input', { type: 'checkbox' });
    cb.checked = this.remember;
    cb.addEventListener('change', () => (this.remember = cb.checked));
    label.createSpan({ text: ` 용어집에도 기억 (사람: ${p.from} → ${p.to})` });
    c.createDiv({ cls: 'r2p-hint', text: '발언 속 이름은 바꾸지 않습니다. 필요하면 ‘용어 고치기’를 쓰세요.' });
    if (p.tooLargeForUndo) c.createDiv({ cls: 'r2p-hint', text: '변경이 커서 되돌리기를 제공하지 않습니다.' });
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '뒤로' }).addEventListener('click', () => {
      this.phase = 'input';
      this.preview = null;
      this.paint();
    });
    const go = bar.createEl('button', { cls: 'mod-cta', text: fixable.length === 0 ? '인물 노트 정리' : `회의 ${fixable.length}개에서 바꾸기` });
    go.addEventListener('click', () => void this.apply());
  }

  private paintProgress(): void {
    const verb = this.phase === 'applying' ? '바꾸는 중' : '확인 중';
    this.progressEl?.setText(this.progress.n > 0 ? `회의 ${this.progress.i}/${this.progress.n} ${verb}…` : `${verb}…`);
  }

  private async scan(to: string): Promise<void> {
    this.phase = 'scanning';
    this.progress = { i: 0, n: 0 };
    this.paint();
    try {
      const p = await previewPersonRename(this.host.buildDeps(), this.o.from, to, {
        signal: this.signal,
        skip: this.skipFn,
        onProgress: (i, n) => {
          this.progress = { i, n };
          if (!this.disposed && this.phase === 'scanning') this.paintProgress();
        },
      });
      if (this.disposed) return;
      this.preview = p;
      this.phase = 'preview';
      this.paint();
    } catch (e) {
      if (!this.disposed) {
        noticeError('회의를 확인하지 못했습니다', e);
        this.phase = 'input';
        this.paint();
      }
    }
  }

  private async apply(): Promise<void> {
    const p = this.preview;
    if (!p) return;
    if (this.host.runner.writesVault()) {
      new Notice('지금 회의를 처리하는 중입니다. 끝난 뒤 다시 시도해 주세요.');
      return;
    }
    this.phase = 'applying';
    this.progress = { i: 0, n: 0 };
    this.paint();
    try {
      const r = await applyPersonRename(this.host.buildDeps(), p, {
        remember: this.remember,
        skip: this.skipFn,
        onProgress: (i, n) => {
          this.progress = { i, n };
          if (!this.disposed) this.paintProgress();
        },
      });
      this.close();
      offerUndo(this.host, r.undo, renameDoneText(p.from, p.to, r));
      const extra = [
        ...(r.people.note ? [r.people.note] : []),
        ...r.warnings,
        ...r.failed.slice(0, 3).map((f) => `${f.path.slice(f.path.lastIndexOf('/') + 1)}: ${f.reason}`),
      ];
      if (extra.length > 0) new Notice(extra.join(' '), 10000);
      this.o.onDone();
    } catch (e) {
      noticeError('이름을 바꾸지 못했습니다', e);
      if (!this.disposed) {
        this.phase = 'preview';
        this.paint();
      }
    }
  }
}

export function openPersonRename(host: ViewHost, o: { from: string; others: string[]; onDone: () => void }): void {
  new PersonRenameModal(host, o).open();
}
