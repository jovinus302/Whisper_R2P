import { Modal, Notice } from 'obsidian';
import { CLOVA_STALE, applyClovaSpeakers, previewClovaSpeakers, type ClovaSpeakerPreview } from '../../app';
import { MAX_CLOVA_CHARS } from '../../share';
import { friendlyError } from '../logic/errors';
import { CLOVA_FLOW_MSG, CLOVA_RUNNING_MSG, clovaPreviewView, clovaResultNotice } from '../logic/clovaSpeakers';
import { noticeError, noticeWithAction, offerUndo, readClipboard } from '../util';
import { runResummarize } from './meetingOps';
import { REDO_BUSY_SPEAKERS } from '../SummaryRedoScheduler';
import type { ViewHost } from './types';

export interface ClovaSpeakersOptions {
  meetingPath: string;
  /** Runs after a successful import (reload the meeting view). */
  onDone?: () => void;
}

class ClovaSpeakersModal extends Modal {
  private preview: ClovaSpeakerPreview | null = null;
  private seq = 0;
  private busy = false;

  private textEl!: HTMLTextAreaElement;
  private fileEl!: HTMLInputElement;
  private previewBtn!: HTMLButtonElement;
  private resultEl!: HTMLElement;
  private okBtn!: HTMLButtonElement;

  constructor(
    private readonly host: ViewHost,
    private readonly o: ClovaSpeakersOptions,
  ) {
    super(host.app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('클로바 화자 가져오기');
    const c = this.contentEl;
    c.createDiv({
      cls: 'r2p-hint',
      text: '같은 녹음으로 만든 클로바노트에서 화자를 지정한 뒤 내보낸 텍스트를 붙여넣거나 .txt 파일을 고르세요. 전사 내용은 그대로 두고, 각 블록의 문장을 클로바 노트와 먼저 맞춰 보고(안 맞으면 시간으로) 찾은 클로바 화자 이름을 붙입니다.',
    });

    const field = c.createDiv({ cls: 'r2p-field' });
    field.createEl('label', { text: '클로바 노트 전사문' });
    this.textEl = field.createEl('textarea', {
      cls: 'r2p-textarea',
      attr: { rows: '8', placeholder: '클로바노트에서 내보낸 텍스트를 붙여넣으세요' },
    });
    this.textEl.addEventListener('input', () => this.clearPreview());

    const row = field.createDiv({ cls: 'r2p-buttons' });
    row.createEl('button', { text: '클립보드에서 붙여넣기' }).addEventListener('click', () => {
      void readClipboard().then((t) => {
        if (t) {
          this.textEl.value = t;
          this.clearPreview();
        } else {
          this.showError('클립보드가 비어 있거나 읽을 수 없습니다. 입력란에 직접 붙여넣어 주세요.');
        }
      });
    });
    this.fileEl = field.createEl('input', { type: 'file', attr: { accept: '.txt,text/plain' } });
    this.fileEl.addClass('r2p-hidden');
    this.fileEl.addEventListener('change', () => void this.pickFile());
    row.createEl('button', { text: '.txt 파일 고르기' }).addEventListener('click', () => this.fileEl.click());
    this.previewBtn = row.createEl('button', { text: '미리 보기' });
    this.previewBtn.addEventListener('click', () => void this.runPreview());

    this.resultEl = c.createDiv({ attr: { 'aria-live': 'polite' } });

    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
    this.okBtn = bar.createEl('button', { text: '적용', cls: 'mod-cta' });
    this.okBtn.addEventListener('click', () => void this.apply());
    this.paint();
  }

  onClose(): void {
    this.seq++;
    this.contentEl.empty();
  }

  private clearPreview(): void {
    this.seq++;
    this.preview = null;
    this.resultEl.empty();
    this.paint();
  }

  private paint(): void {
    const view = this.preview ? clovaPreviewView(this.preview) : null;
    this.okBtn.disabled = !(view && view.canApply && !this.busy);
    this.previewBtn.disabled = this.busy;
  }

  private showError(msg: string): void {
    this.resultEl.empty();
    this.resultEl.createDiv({ cls: 'r2p-fix-error', text: msg });
  }

  private blocked(): string | null {
    const r = this.host.runner;
    if (r.writesVault() || r.targets(this.o.meetingPath)) return CLOVA_RUNNING_MSG;
    if (this.host.flows.busy(this.o.meetingPath)) return CLOVA_FLOW_MSG;
    if (this.host.redo.running(this.o.meetingPath)) return REDO_BUSY_SPEAKERS;
    return null;
  }

  private async pickFile(): Promise<void> {
    const file = this.fileEl.files?.[0];
    if (!file) return;
    this.fileEl.value = '';
    if (file.size > MAX_CLOVA_CHARS) {
      this.showError('파일이 너무 큽니다.');
      return;
    }
    try {
      this.textEl.value = await file.text();
    } catch (e) {
      this.showError(friendlyError(e).message);
      return;
    }
    this.clearPreview();
    await this.runPreview();
  }

  private async runPreview(): Promise<void> {
    if (this.busy) return;
    const seq = ++this.seq;
    this.preview = null;
    this.busy = true;
    this.paint();
    try {
      const p = await previewClovaSpeakers(this.host.buildDeps(), this.o.meetingPath, this.textEl.value);
      if (seq !== this.seq) return; // the input changed meanwhile
      this.preview = p;
      this.renderPreview(p);
    } catch (e) {
      if (seq !== this.seq) return;
      this.showError(friendlyError(e).message);
    } finally {
      this.busy = false;
      this.paint();
    }
  }

  private renderPreview(p: ClovaSpeakerPreview): void {
    const v = clovaPreviewView(p);
    const el = this.resultEl;
    el.empty();
    el.createEl('strong', { text: v.headline });
    if (v.mapping.length > 0) {
      const ul = el.createEl('ul');
      for (const m of v.mapping) ul.createEl('li', { text: m });
    }
    for (const n of v.notes) el.createDiv({ cls: 'r2p-hint', text: n });
    for (const w of v.warnings) el.createDiv({ cls: 'r2p-hint is-warn', text: w });
    if (v.weak.length > 0) {
      const d = el.createEl('details');
      d.createEl('summary', { text: `확인할 블록 ${p.weak.length}개` });
      const ul = d.createEl('ul');
      for (const w of v.weak) ul.createEl('li', { text: w });
    }
  }

  private async apply(): Promise<void> {
    const p = this.preview;
    if (!p || this.busy || !clovaPreviewView(p).canApply) return;
    const why = this.blocked();
    if (why) {
      new Notice(why, 6000);
      return;
    }
    this.busy = true;
    this.paint();
    try {
      const r = await applyClovaSpeakers(this.host.buildDeps(), p);
      this.close();
      offerUndo(this.host, r.undo, clovaResultNotice(r));
      for (const w of r.warnings) new Notice(w, 8000);
      const scheduled = r.changed > 0 ? await this.host.redo.notify(this.o.meetingPath, 'batch') : false;
      if (r.summaryStale && !scheduled) {
        noticeWithAction(
          '요약은 이전 화자 기준으로 만들어졌습니다.',
          '요약 다시 만들기',
          () => void runResummarize(this.host, this.o.meetingPath, this.o.onDone),
          10000,
        );
      }
      this.o.onDone?.();
    } catch (e) {
      this.busy = false;
      if (e instanceof Error && e.message === CLOVA_STALE) this.clearPreview();
      else this.paint();
      noticeError('화자를 가져오지 못했습니다', e);
    }
  }
}

export function openClovaSpeakers(host: ViewHost, o: ClovaSpeakersOptions): void {
  new ClovaSpeakersModal(host, o).open();
}
