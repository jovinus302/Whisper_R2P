import { Modal, Notice } from 'obsidian';
import { inspectAudio, planSegments, releaseAudio } from '../audio';
import { titleFromFileName } from '../app';
import { MeetingForm } from './MeetingForm';
import { loadDraft } from './RunController';
import { deleteJob, discardJobBody, resumeBannerText, type UnfinishedJob } from './logic/jobs';
import { PRIOR_RATIO, SAVE_SEC, SUMMARIZE_SEC, formatClock, formatDuration } from './logic/progress';
import { startTimeFromFile } from './logic/recordingMeta';
import { detectMinutesDate, detectMinutesTitle, parseRoleMap } from './logic/minutesForm';
import { HOME } from './logic/route';
import { adapterJobIO } from '../platform/jobio';
import { confirmModal } from './ConfirmModal';
import { RunCard } from './view/RunPanel';
import type { ViewHost } from './view/types';
import { readClipboard, renderError } from './util';

/** Wraps the meeting form in a closed `세부 지정` section when quick start is on; otherwise the form goes straight into `parent`. */
function formContainer(parent: HTMLElement, quick: boolean): { host: HTMLElement; details: HTMLDetailsElement | null } {
  if (!quick) return { host: parent, details: null };
  const details = parent.createEl('details', { cls: 'r2p-details r2p-form-details' });
  details.createEl('summary', { text: '세부 지정 (제목·프로젝트·참석자·일시)' });
  return { host: details.createDiv(), details };
}

export interface RecordingModalOptions {
  /** Resume an unfinished job: the kept copy is used, or the user picks the same file again; finished segments are skipped. */
  resume?: UnfinishedJob;
}

/** Shared behaviour: a form that hands the run to the plugin-level controller, then steps aside. */
abstract class RunModal extends Modal {
  protected footerEl!: HTMLElement;
  protected errorEl!: HTMLElement;
  protected runCard: RunCard | null = null;
  private runEl: HTMLElement | null = null;

  constructor(protected readonly host: ViewHost) {
    super(host.app);
    this.modalEl.addClass('r2p-modal');
  }

  protected buildFooter(parent: HTMLElement): void {
    this.errorEl = parent.createDiv();
    this.footerEl = parent.createDiv({ cls: 'r2p-buttons r2p-footer' });
  }

  protected status(text: string, error = false): void {
    this.errorEl.empty();
    this.errorEl.createDiv({ cls: error ? 'r2p-status r2p-error' : 'r2p-status', text });
  }

  protected setButtons(buttons: { text: string; cta?: boolean; disabled?: boolean; onClick: () => void }[]): HTMLButtonElement[] {
    this.footerEl.empty();
    return buttons.map((b) => {
      const el = this.footerEl.createEl('button', { text: b.text });
      if (b.cta) el.addClass('mod-cta');
      el.disabled = !!b.disabled;
      el.addEventListener('click', b.onClick);
      return el;
    });
  }

  /** A run was started: when the R2P view is open it shows the run (the modal closes), otherwise the modal shows it. */
  protected handOver(): void {
    if (this.host.app.workspace.getLeavesOfType('r2p-meetings').length > 0) {
      this.close();
      return;
    }
    this.contentEl.empty();
    this.titleEl.setText('처리 중');
    this.runEl = this.contentEl.createDiv();
    this.runCard = new RunCard(this.runEl, this.host, {
      openMeeting: (path, tab) => {
        this.close();
        void this.host.openView({ screen: 'meeting', path, tab });
      },
      openHome: () => {
        this.close();
        void this.host.openView(HOME);
      },
    });
    const bar = this.contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '닫기 (계속 처리)' }).addEventListener('click', () => this.close());
    bar.createEl('button', { text: 'R2P 화면에서 보기' }).addEventListener('click', () => {
      this.close();
      void this.host.openView(HOME);
    });
  }

  protected startOrExplain(start: () => void): void {
    try {
      start();
    } catch (e) {
      if (e instanceof Error && e.message === 'busy') {
        this.status('이미 처리 중인 작업이 있습니다. 끝난 뒤에 시작해 주세요.', true);
        return;
      }
      throw e;
    }
    this.handOver();
  }

  onClose(): void {
    // Closing never stops a run: the controller owns it.
    this.runCard?.dispose();
    this.runCard = null;
    this.contentEl.empty();
  }
}

export class ProcessRecordingModal extends RunModal {
  private file: File | null = null;
  private form!: MeetingForm;
  private fileInfoEl!: HTMLElement;
  private fileInput!: HTMLInputElement;
  private segmentAudioSec: number | null = null;
  private details: HTMLDetailsElement | null = null;
  private userEdited = false;
  private started = false;
  private draftApplied = false;

  constructor(
    host: ViewHost,
    private readonly getDeps: () => ReturnType<ViewHost['buildDeps']>,
    private readonly opts: RecordingModalOptions = {},
  ) {
    super(host);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(this.opts.resume ? '이어서 처리' : '녹음 처리');
    const job = this.opts.resume;
    if (job) {
      const banner = contentEl.createDiv({ cls: 'r2p-banner', text: resumeBannerText(job, job.audioCache ? 'checking' : 'pick') });
      if (job.audioCache) void this.useKeptCopy(job, banner);
    }
    const pick = contentEl.createDiv({ cls: 'r2p-field' });
    pick.createEl('label', { text: '녹음 파일 (m4a)' });
    const input = pick.createEl('input', { type: 'file', cls: 'r2p-hidden' });
    this.fileInput = input;
    input.accept = 'audio/*,.m4a';
    const btn = pick.createEl('button', { cls: 'r2p-filepick-btn mod-cta', text: '녹음 파일 고르기' });
    btn.addEventListener('click', () => input.click());
    this.fileInfoEl = pick.createDiv({ cls: 'r2p-hint r2p-fileinfo', text: this.host.settings.keepAudioCopy === false ? '오디오는 볼트에 복사되지 않고 전사 서버로만 전송됩니다.' : '오디오는 노트로 저장되지 않고 전사 서버로만 전송됩니다. 처리가 끝나기 전까지 플러그인 폴더에 임시 사본을 두었다가 끝나면 지웁니다.' });
    input.addEventListener('change', () => void this.onPick(input.files?.[0] ?? null));
    const quick = this.host.settings.quickStart !== false;
    if (quick) {
      pick.createDiv({ cls: 'r2p-hint', text: '파일을 고르면 바로 처리를 시작합니다. 직접 정하려면 먼저 ‘세부 지정’을 펼치세요.' });
    }
    const fc = formContainer(contentEl, quick);
    this.details = fc.details;
    this.form = new MeetingForm(this.getDeps(), { title: '', startedAt: new Date() });
    this.form.render(fc.host);
    for (const ev of ['input', 'change']) fc.host.addEventListener(ev, () => (this.userEdited = true));
    this.buildFooter(contentEl);
    this.refreshButtons();
  }

  /** Resume without a file picker: loads the kept copy; when it is gone or does not match, the user picks the file as before. */
  private async useKeptCopy(job: UnfinishedJob, banner: HTMLElement): Promise<void> {
    const meta = job.audioCache;
    const cache = this.getDeps().audioCache;
    const file = meta && cache ? await cache.load(meta, job.fileName, job.fingerprint) : null;
    if (!file) {
      banner.setText(resumeBannerText(job, 'pick'));
      return;
    }
    banner.setText(resumeBannerText(job, 'cached'));
    await this.onPick(file);
  }

  private refreshButtons(): void {
    const buttons = [{ text: '처리 시작', cta: true, disabled: this.file === null, onClick: () => this.start() }];
    const job = this.opts.resume;
    this.setButtons(
      job
        ? [
            ...buttons,
            {
              text: '이 작업 기록 삭제',
              disabled: false,
              cta: false,
              onClick: () => {
                void confirmModal(this.app, {
                  title: '작업 기록 삭제',
                  body: discardJobBody(job),
                  ok: '삭제',
                  cancel: '취소',
                  danger: true,
                }).then(async (ok) => {
                  if (!ok) return;
                  await deleteJob(adapterJobIO(this.app.vault.adapter), this.host.pluginDir, job.fingerprint);
                  this.close();
                });
              },
            },
          ]
        : buttons,
    );
  }

  private async onPick(f: File | null): Promise<void> {
    this.file = f;
    this.segmentAudioSec = null;
    this.errorEl.empty();
    if (!f) {
      this.refreshButtons();
      return;
    }
    const s = this.host.settings;
    let line = `${f.name} · ${(f.size / 1024 / 1024).toFixed(1)} MB`;
    let duration: number | null = null;
    try {
      const info = await inspectAudio({ blob: f, name: f.name, lastModified: f.lastModified });
      try {
        const plan = planSegments(info, { maxSegmentSeconds: s.maxSegmentSeconds, maxSegmentBytes: s.maxSegmentBytes, overlapSeconds: s.overlapSeconds });
        const n = plan.items.length;
        duration = info.durationSec;
        this.segmentAudioSec = n > 0 ? info.durationSec / n : null;
        line += ` · ${formatClock(info.durationSec)} · 구간 ${n}개 · 예상 처리 시간 ${formatDuration(info.durationSec * PRIOR_RATIO + SUMMARIZE_SEC + SAVE_SEC)}`;
      } finally {
        releaseAudio(info);
      }
    } catch (e) {
      this.file = null;
      this.fileInfoEl.setText(f.name);
      renderError(this.errorEl, e, { 'pick-file': () => this.fileInput.click() });
      this.refreshButtons();
      return;
    }
    this.fileInfoEl.setText(line);
    this.form.setTitleIfEmpty(titleFromFileName(f.name));
    this.form.setDate(startTimeFromFile(f.name, f.lastModified, duration));
    const draft = loadDraft(this.app, f.name, f.size);
    if (draft) {
      this.draftApplied = true;
      const when = new Date(draft.startedAt);
      this.form.setValues({ title: draft.title, project: draft.project, attendees: draft.attendees, ...(Number.isNaN(when.getTime()) ? {} : { startedAt: when }) });
      this.errorEl.createDiv({ cls: 'r2p-hint', text: '이전에 입력한 제목·참석자를 불러왔습니다.' });
    }
    const job = this.opts.resume;
    if (job && job.fileName !== f.name) {
      this.errorEl.createDiv({ cls: 'r2p-hint', text: '선택한 파일 이름이 이전 작업과 다릅니다. 같은 녹음이면 그대로 진행해도 됩니다.' });
    }
    this.refreshButtons();
    // Quick start: nothing to decide (details closed, nothing typed), so go. A resume of another file waits for the user;
    // so does a resume without the saved form (drafts are per device), which could otherwise file it differently.
    const quick = this.host.settings.quickStart !== false;
    const resumeNeedsForm = job !== undefined && job !== null && !this.draftApplied;
    if (quick && !this.details?.open && !this.userEdited && !this.started && !(job && job.fileName !== f.name) && !resumeNeedsForm) {
      this.started = true;
      if (this.draftApplied) new Notice('이전에 입력한 제목·참석자로 시작했습니다.', 4000);
      this.start();
    }
  }

  private start(): void {
    const file = this.file;
    if (!file) {
      this.status('녹음 파일을 먼저 선택해 주세요.', true);
      return;
    }
    this.startOrExplain(() => this.host.runner.startRecording({ file, form: this.form.values(), segmentAudioSec: this.segmentAudioSec }));
  }
}

export class PasteTranscriptModal extends RunModal {
  private form!: MeetingForm;
  private textEl!: HTMLTextAreaElement;

  constructor(
    host: ViewHost,
    private readonly getDeps: () => ReturnType<ViewHost['buildDeps']>,
  ) {
    super(host);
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
    this.form.render(formContainer(contentEl, this.host.settings.quickStart !== false).host);
    this.buildFooter(contentEl);
    this.setButtons([{ text: '정리 시작', cta: true, onClick: () => this.start() }]);
  }

  private start(): void {
    const text = this.textEl.value;
    if (text.trim() === '') {
      this.status('전사문을 붙여넣어 주세요.', true);
      return;
    }
    this.startOrExplain(() => this.host.runner.startPasted({ text, form: this.form.values() }));
  }
}

const MAX_MINUTES_FILE_BYTES = 2 * 1024 * 1024;

/** Already-written minutes (pasted or from a .txt/.md file) -> a meeting. */
export class ImportMinutesModal extends RunModal {
  private form!: MeetingForm;
  private textEl!: HTMLTextAreaElement;
  private hintEl!: HTMLElement;
  private roleEl!: HTMLInputElement;
  private mode: 'restructure' | 'verbatim' = 'restructure';

  constructor(
    host: ViewHost,
    private readonly getDeps: () => ReturnType<ViewHost['buildDeps']>,
  ) {
    super(host);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText('회의록 가져오기');
    const box = contentEl.createDiv({ cls: 'r2p-field' });
    box.createEl('label', { text: '회의록 (다른 앱의 요약, 받은 회의록, 직접 쓴 메모 등)' });
    this.textEl = box.createEl('textarea', { cls: 'r2p-textarea', attr: { rows: '12', placeholder: '여기에 붙여넣으세요' } });
    const btns = box.createDiv({ cls: 'r2p-buttons r2p-inline-buttons' });
    const pasteBtn = btns.createEl('button', { text: '클립보드에서 붙여넣기' });
    const fileBtn = btns.createEl('button', { text: '파일에서 불러오기 (.txt, .md)' });
    const fileInput = box.createEl('input', { type: 'file', cls: 'r2p-hidden' });
    fileInput.accept = '.txt,.md,.markdown,text/plain,text/markdown';
    this.hintEl = box.createDiv({ cls: 'r2p-hint' });
    pasteBtn.addEventListener('click', () => {
      void readClipboard().then((t) => {
        if (t) {
          this.textEl.value = t;
          this.afterFill(null);
        } else this.status('클립보드가 비어 있거나 읽을 수 없습니다. 입력란에 직접 붙여넣어 주세요.', true);
      });
    });
    fileBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0] ?? null;
      fileInput.value = '';
      if (f) void this.loadFile(f);
    });
    this.textEl.addEventListener('paste', () => window.setTimeout(() => this.afterFill(null), 0));
    this.textEl.addEventListener('change', () => this.afterFill(null));

    const modes = contentEl.createDiv({ cls: 'r2p-field r2p-mode-field' });
    modes.createEl('label', { text: '저장 방법' });
    const defs: { value: 'restructure' | 'verbatim'; text: string }[] = [
      { value: 'restructure', text: '정리해서 저장 — 결정·할 일을 회의록에 적힌 대로 옮겨 프로젝트에 반영합니다' },
      { value: 'verbatim', text: '원문 그대로 저장 — 모델을 쓰지 않고 그대로 보관합니다 (나중에 ‘구조화하기’ 가능)' },
    ];
    for (const d of defs) {
      const row = modes.createEl('label', { cls: 'r2p-radio-row' });
      const radio = row.createEl('input', { type: 'radio', attr: { name: 'r2p-minutes-mode', value: d.value } });
      radio.checked = d.value === this.mode;
      radio.addEventListener('change', () => {
        if (radio.checked) this.mode = d.value;
      });
      row.createSpan({ text: d.text });
    }
    modes.createDiv({ cls: 'r2p-hint', text: '회의록에 없는 내용·담당자·기한은 만들지 않습니다. 원문은 그대로 함께 보관됩니다.' });

    this.form = new MeetingForm(this.getDeps(), { title: '', startedAt: new Date(), splitDateTime: true });
    this.form.render(contentEl);
    const rr = contentEl.createDiv({ cls: 'r2p-field' });
    rr.createEl('label', { text: '직함 → 사람 (선택)' });
    this.roleEl = rr.createEl('input', { type: 'text', placeholder: '예: PM=한새봄, CTO=서지호' });
    rr.createDiv({ cls: 'r2p-hint', text: '회의록에 직함만 적혀 있을 때, 그 직함이 누구인지 알려 줍니다. 이 가져오기에만 쓰이며 참석자로 추가됩니다.' });
    this.buildFooter(contentEl);
    this.setButtons([{ text: '가져오기', cta: true, onClick: () => this.start() }]);
  }

  private async loadFile(f: File): Promise<void> {
    if (f.size > MAX_MINUTES_FILE_BYTES) {
      this.status('파일이 너무 큽니다 (2 MB 초과). 나누어 가져와 주세요.', true);
      return;
    }
    try {
      this.textEl.value = await f.text();
    } catch {
      this.status('파일을 읽지 못했습니다. 텍스트 파일(.txt, .md)인지 확인해 주세요.', true);
      return;
    }
    this.errorEl.empty();
    this.afterFill(f.name);
    this.hintEl.setText(`파일을 불러왔습니다: ${f.name}`);
  }

  /** Reads title and date out of the text into the form (never over what the user typed). */
  private afterFill(fileName: string | null): void {
    const text = this.textEl.value;
    if (text.trim() === '') return;
    this.errorEl.empty();
    const title = detectMinutesTitle(text);
    let found = false;
    if (title !== null) {
      this.form.setTitleDetected(title);
      found = true;
    } else if (fileName !== null) {
      this.form.setTitleIfEmpty(titleFromFileName(fileName));
    }
    const when = detectMinutesDate(text, new Date());
    let timeMissing = false;
    if (when !== null && !this.form.dateTouched()) {
      this.form.setDateParts(when.date, when.time);
      found = true;
      timeMissing = when.time === null;
    }
    if (found) {
      this.hintEl.setText(
        `본문에서 제목·날짜를 찾아 넣었습니다. 다르면 고쳐 주세요.${timeMissing ? ' 시간은 적혀 있지 않아 비워 두었습니다.' : ''}`,
      );
    }
  }

  private start(): void {
    const text = this.textEl.value;
    if (text.trim() === '') {
      this.status('회의록을 붙여넣어 주세요.', true);
      return;
    }
    const roleMap = parseRoleMap(this.roleEl.value);
    const form = this.form.values();
    const have = new Set(form.attendees.map((a) => a.trim()));
    const attendees = [...form.attendees, ...Object.values(roleMap).filter((n) => !have.has(n) && have.add(n))];
    this.startOrExplain(() =>
      this.host.runner.startPasted({
        text,
        form: { ...form, attendees },
        minutes: { mode: this.mode, ...(Object.keys(roleMap).length > 0 ? { roleMap } : {}) },
      }),
    );
  }
}

export function noticeBusy(): void {
  new Notice('이미 처리 중인 작업이 있습니다. 끝난 뒤에 시작해 주세요.', 6000);
}
