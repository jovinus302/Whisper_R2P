import { App, Modal, Notice } from 'obsidian';
import {
  FinalizeCancelledError,
  processPastedTranscript,
  processRecording,
  titleFromFileName,
  type AppDeps,
  type ProcessRecordingResult,
  type RecordingProgress,
} from '../app';
import { MeetingForm } from './MeetingForm';
import { friendlySegmentError, type ErrorAction } from './logic/errors';
import { DUPLICATE_MESSAGE, LOCKED_MESSAGE, duplicateChoices, lockedChoices, type RunOptions } from './logic/reprocess';
import { acquireWakeLock, errorText, openNote, readClipboard, renderError, type WakeLockHandle } from './util';

const STAGE_TEXT: Record<string, string> = {
  inspect: '파일 분석 중',
  plan: '구간 나누는 중',
  stitch: '전사문 합치는 중',
  done: '전사 완료',
  summarize: '회의 내용 정리 중',
  write: '노트 저장 중',
  context: '프로젝트 맥락 갱신 중',
};

function progressText(p: RecordingProgress): string {
  if (p.stage === 'transcribe') return `구간 ${p.segmentIndex + 1}/${p.segmentCount} 전사 중`;
  return STAGE_TEXT[p.stage] ?? p.stage;
}

function doneMessage(warnings: number, extra = ''): string {
  return `회의 노트를 만들었습니다${extra}${warnings > 0 ? ` (경고 ${warnings}건: 노트의 안내를 확인하세요)` : ''}`;
}

/** Modal base: a status line, a progress bar and a button row that can be rebuilt per state. */
export interface ModalDoneOptions {
  /** Called with the meeting note path instead of opening the note. */
  onDone?: (notePath: string) => void;
}

abstract class ProgressModal extends Modal {
  protected statusEl!: HTMLElement;
  protected barEl!: HTMLProgressElement;
  protected buttonsEl!: HTMLElement;
  protected keepOnEl!: HTMLElement;
  protected errorEl!: HTMLElement;
  protected closed = false;

  constructor(
    app: App,
    protected readonly getDeps: () => AppDeps,
    protected readonly onOpenSettings?: () => void,
    protected readonly opts: ModalDoneOptions = {},
  ) {
    super(app);
    this.modalEl.addClass('r2p-modal');
  }

  /** Hands the finished meeting note to the caller (R2P view) or opens it in the editor. */
  protected openResult(notePath: string): void {
    if (this.opts.onDone) this.opts.onDone(notePath);
    else void openNote(this.app, notePath);
  }

  protected buildProgress(parent: HTMLElement): void {
    this.statusEl = parent.createDiv({ cls: 'r2p-status' });
    this.errorEl = parent.createDiv();
    this.keepOnEl = parent.createDiv({ cls: 'r2p-hint r2p-hidden', text: '처리 중에는 이 화면을 켜 두세요' });
    this.barEl = parent.createEl('progress', { cls: 'r2p-bar r2p-hidden' });
    this.barEl.max = 1;
    this.buttonsEl = parent.createDiv({ cls: 'r2p-buttons r2p-footer' });
  }

  protected showKeepOn(show: boolean): void {
    this.keepOnEl.toggleClass('r2p-hidden', !show);
  }

  protected settingsHandlers(): Partial<Record<ErrorAction, () => void>> {
    const open = this.onOpenSettings;
    return open
      ? {
          'open-settings': () => {
            this.close();
            open();
          },
        }
      : {};
  }

  /** Friendly error block (message, next step, action button, details) in place of the status line. */
  protected showError(e: unknown, handlers: Partial<Record<ErrorAction, () => void>> = {}): void {
    this.statusEl.setText('');
    this.statusEl.removeClass('r2p-error');
    this.errorEl.empty();
    renderError(this.errorEl, e, { ...this.settingsHandlers(), ...handlers });
  }

  protected status(text: string, error = false): void {
    this.errorEl.empty();
    this.statusEl.setText(text);
    this.statusEl.toggleClass('r2p-error', error);
  }

  protected setButtons(buttons: { text: string; cta?: boolean; onClick: () => void }[]): void {
    this.buttonsEl.empty();
    for (const b of buttons) {
      const el = this.buttonsEl.createEl('button', { text: b.text });
      if (b.cta) el.addClass('mod-cta');
      el.addEventListener('click', b.onClick);
    }
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }
}

export class ProcessRecordingModal extends ProgressModal {
  private file: File | null = null;
  private form!: MeetingForm;
  private fileInfoEl!: HTMLElement;
  private fileInput!: HTMLInputElement;
  private abort: AbortController | null = null;
  private wake: WakeLockHandle | null = null;

  constructor(app: App, getDeps: () => AppDeps, onOpenSettings?: () => void, opts: ModalDoneOptions = {}) {
    super(app, getDeps, onOpenSettings, opts);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText('녹음 처리');
    const pick = contentEl.createDiv({ cls: 'r2p-field' });
    pick.createEl('label', { text: '녹음 파일 (m4a)' });
    const input = pick.createEl('input', { type: 'file' });
    this.fileInput = input;
    input.accept = 'audio/*,.m4a';
    this.fileInfoEl = pick.createDiv({ cls: 'r2p-hint', text: '오디오는 볼트에 복사되지 않고 전사 서버로만 전송됩니다.' });
    input.addEventListener('change', () => {
      const f = input.files?.[0] ?? null;
      this.file = f;
      if (f) {
        this.form.setTitleIfEmpty(titleFromFileName(f.name));
        this.form.setDate(new Date(f.lastModified));
        this.fileInfoEl.setText(`${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)`);
      }
    });
    this.form = new MeetingForm(this.getDeps(), { title: '', startedAt: new Date() });
    this.form.render(contentEl);
    this.buildProgress(contentEl);
    this.setButtons([{ text: '처리 시작', cta: true, onClick: () => void this.run({}) }]);
  }

  private async run(opts: RunOptions): Promise<void> {
    if (!this.file) {
      this.status('녹음 파일을 먼저 선택해 주세요.', true);
      return;
    }
    const file = this.file;
    const deps = this.getDeps();
    const v = this.form.values();
    this.form.disable(true);
    this.abort = new AbortController();
    const abort = this.abort;
    this.barEl.removeClass('r2p-hidden');
    this.barEl.removeAttribute('value'); // indeterminate until the segment count is known
    this.status('시작하는 중');
    this.setButtons([{ text: '취소', onClick: () => this.cancel() }]);
    this.showKeepOn(true);
    this.wake = await acquireWakeLock();

    let result: ProcessRecordingResult;
    try {
      result = await processRecording(
        deps,
        {
          source: { blob: file, name: file.name, lastModified: file.lastModified },
          title: v.title,
          project: v.project,
          attendees: v.attendees,
          startedAt: v.startedAt,
        },
        {
          signal: abort.signal,
          allowGaps: opts.allowGaps,
          allowDuplicate: opts.allowDuplicate,
          duplicateMode: opts.duplicateMode,
          overwriteReviewed: opts.overwriteReviewed,
          onProgress: (p) => {
            if (this.closed) return;
            this.status(progressText(p));
            if (p.stage === 'transcribe' && p.segmentCount > 0) {
              this.barEl.max = p.segmentCount;
              this.barEl.value = p.segmentIndex;
            } else if (p.stage !== 'inspect' && p.stage !== 'plan') {
              this.barEl.removeAttribute('value');
            }
          },
        },
      );
    } catch (e) {
      await this.wake?.release();
      this.wake = null;
      if (this.closed) {
        new Notice(`녹음 처리 실패: ${errorText(e)}`);
        return;
      }
      this.barEl.addClass('r2p-hidden');
      this.showKeepOn(false);
      this.showError(e, { 'pick-file': () => this.fileInput.click() });
      this.form.disable(false);
      this.setButtons([
        { text: '다시 시도 (끝난 구간은 건너뜀)', cta: true, onClick: () => void this.run(opts) },
        { text: '닫기', onClick: () => this.close() },
      ]);
      return;
    }
    await this.wake?.release();
    this.wake = null;
    this.handle(result, opts);
  }

  private cancel(): void {
    this.abort?.abort();
    this.status('취소하는 중 (진행 중인 단계가 끝나면 멈춥니다)');
  }

  private handle(result: ProcessRecordingResult, opts: RunOptions): void {
    if (result.status === 'done') {
      new Notice(doneMessage(result.final.warnings.length, ` (구간 ${result.segmentCount}개${result.resumed ? ', 이어서 처리' : ''})`));
      if (result.final.summaryError) new Notice('요약에 실패해 전사만 저장했습니다. 노트의 안내를 확인하세요.');
      if (!this.closed) {
        this.openResult(result.notePath);
        this.close();
      }
      return;
    }
    if (this.closed) return;
    this.barEl.addClass('r2p-hidden');
    this.showKeepOn(false);
    this.form.disable(false);
    switch (result.status) {
      case 'duplicate':
      case 'locked': {
        const locked = result.status === 'locked';
        this.status(locked ? LOCKED_MESSAGE : DUPLICATE_MESSAGE);
        const notePath = result.notePath;
        const choices = locked ? lockedChoices(opts) : duplicateChoices(opts);
        this.setButtons(
          choices.map((c) => ({
            text: c.text,
            cta: c.cta,
            onClick: () => {
              if (c.options === null) {
                this.openResult(notePath);
                this.close();
              } else void this.run(c.options);
            },
          })),
        );
        return;
      }
      case 'partial': {
        const list = result.failed.map((f) => `구간 ${f.index + 1}`).join(', ');
        this.status(`${result.failed.length}개 구간 실패 (${list})`, true);
        this.errorEl.empty();
        renderError(this.errorEl, friendlySegmentError(result.failed[0]?.error ?? ''), this.settingsHandlers());
        this.setButtons([
          { text: '다시 시도', cta: true, onClick: () => void this.run(opts) },
          { text: '빈 구간 표시하고 저장', onClick: () => void this.run({ ...opts, allowGaps: true }) },
        ]);
        return;
      }
      case 'cancelled':
        this.status('취소했습니다. 노트는 저장하지 않았습니다. 이어서 처리하면 끝난 전사·요약은 다시 하지 않습니다.');
        this.setButtons([{ text: '이어서 처리', cta: true, onClick: () => void this.run(opts) }]);
        return;
      default:
        this.status('작업을 중단했습니다.');
        this.setButtons([{ text: '다시 시도', onClick: () => void this.run(opts) }]);
    }
  }

  onClose(): void {
    this.abort?.abort(); // resumable: the job keeps finished segments
    void this.wake?.release();
    super.onClose();
  }
}

export class PasteTranscriptModal extends ProgressModal {
  private form!: MeetingForm;
  private textEl!: HTMLTextAreaElement;
  private running = false;
  private abort: AbortController | null = null;
  private wake: WakeLockHandle | null = null;

  constructor(app: App, getDeps: () => AppDeps, onOpenSettings?: () => void, opts: ModalDoneOptions = {}) {
    super(app, getDeps, onOpenSettings, opts);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText('전사문 붙여넣어 정리');
    const box = contentEl.createDiv({ cls: 'r2p-field' });
    box.createEl('label', { text: '전사문 (예: 클로바노트에서 복사)' });
    this.textEl = box.createEl('textarea', { cls: 'r2p-textarea', attr: { rows: '10', placeholder: '여기에 붙여넣으세요' } });
    const pasteBtn = box.createEl('button', { text: '클립보드에서 붙여넣기' });
    pasteBtn.addEventListener('click', () => {
      void readClipboard().then((t) => {
        if (t) this.textEl.value = t;
        else this.status('클립보드가 비어 있거나 읽을 수 없습니다. 입력란에 직접 붙여넣어 주세요.', true);
      });
    });
    box.createDiv({ cls: 'r2p-hint', text: '인식 형식: 클로바노트 복사본("이름 00:00" 줄 + 내용), "이름: 내용", 일반 텍스트(화자 구분 없이 처리).' });
    this.form = new MeetingForm(this.getDeps(), { title: '', startedAt: new Date() });
    this.form.render(contentEl);
    this.buildProgress(contentEl);
    this.setButtons([{ text: '정리 시작', cta: true, onClick: () => void this.run() }]);
  }

  private async run(): Promise<void> {
    if (this.running) return;
    const text = this.textEl.value;
    if (text.trim() === '') {
      this.status('전사문을 붙여넣어 주세요.', true);
      return;
    }
    const v = this.form.values();
    this.running = true;
    this.form.disable(true);
    this.textEl.disabled = true;
    this.barEl.removeClass('r2p-hidden');
    this.barEl.removeAttribute('value');
    this.abort = new AbortController();
    const abort = this.abort;
    this.showKeepOn(true);
    this.setButtons([{ text: '취소', onClick: () => this.abort?.abort() }]);
    this.status('회의 내용 정리 중');
    this.wake = await acquireWakeLock();
    try {
      const r = await processPastedTranscript(
        this.getDeps(),
        { text, title: v.title, project: v.project, attendees: v.attendees, startedAt: v.startedAt },
        (stage) => !this.closed && this.status(stage === 'summarize' ? '회의 내용 정리 중' : stage === 'write' ? '노트 저장 중' : '프로젝트 맥락 갱신 중'),
        abort.signal,
      );
      new Notice(doneMessage(r.final.warnings.length));
      if (r.final.summaryError) new Notice('요약에 실패해 전사만 저장했습니다. 노트의 안내를 확인하세요.');
      if (!this.closed) {
        this.openResult(r.notePath);
        this.close();
      }
    } catch (e) {
      this.running = false;
      if (e instanceof FinalizeCancelledError) {
        if (this.closed) return;
        this.barEl.addClass('r2p-hidden');
        this.showKeepOn(false);
        this.form.disable(false);
        this.textEl.disabled = false;
        this.status('취소했습니다. 노트는 저장하지 않았습니다.');
        this.setButtons([{ text: '다시 시작', cta: true, onClick: () => void this.run() }]);
        return;
      }
      if (this.closed) {
        new Notice(`전사문 정리 실패: ${errorText(e)}`);
        return;
      }
      this.barEl.addClass('r2p-hidden');
      this.form.disable(false);
      this.textEl.disabled = false;
      this.showError(e);
      this.showKeepOn(false);
      this.setButtons([{ text: '다시 시도', cta: true, onClick: () => void this.run() }]);
    } finally {
      await this.wake?.release();
      this.wake = null;
    }
  }

  onClose(): void {
    this.abort?.abort();
    void this.wake?.release();
    super.onClose();
  }
}
