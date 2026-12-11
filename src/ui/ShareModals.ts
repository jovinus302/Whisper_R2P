import { App, Modal, Notice } from 'obsidian';
import {
  adviseAttached,
  applyAdvice,
  askMeeting,
  assignSpeakers,
  attachAsked,
  copyForGpt,
  loadMeeting,
  listSpeakers,
  loadSpeakers,
  pasteAnswer,
  reviseAdviceFor,
  type AppDeps,
  type PasteAnswerResult,
  type SpeakerInfo,
} from '../app';
import type { Transcript } from '../types';
import { formatHms, type Advice, type AskResult, type AskScope, type ClipboardKind } from '../vault';
import { friendlyError, friendlySegmentError, type ErrorAction, type FriendlyError } from './logic/errors';
import { PERSON_RANK } from './logic/personRank';
import { peopleTrashedText } from './logic/speakers';
import { errorText, noticeError, parseTimeInput, readClipboard, renderError, writeClipboard } from './util';

/** Raw error strings from the app layer: gateway kinds get the friendly row, anything else is shown as is. */
function friendlyFromString(raw: string): FriendlyError {
  if (raw.startsWith('Gateway ')) return friendlySegmentError(raw);
  return { message: raw, next: '', action: 'retry', detail: raw };
}

/** Advice view: prose, proposed changes as checkboxes (all unchecked), follow-up instruction, apply button. */
class AdviceSection {
  private advice: Advice | null;
  private adviceError: FriendlyError | null;
  private readonly checked = new Set<string>();
  private busy = false;
  private applied = false;

  constructor(
    private readonly el: HTMLElement,
    private readonly getDeps: () => AppDeps,
    private readonly meetingPath: string,
    private readonly analysisId: string,
    initial: PasteAnswerResult,
    private readonly onOpenSettings?: () => void,
  ) {
    this.advice = initial.advice;
    this.adviceError = initial.adviceError === null ? null : friendlyFromString(initial.adviceError);
    this.render();
  }

  private render(note = ''): void {
    const el = this.el;
    el.empty();
    el.createEl('h4', { text: 'AI 조언' });
    if (this.adviceError || !this.advice) {
      el.createEl('h5', { text: '분석 실패' });
      renderError(el, this.adviceError ?? friendlyError(new Error('unknown')), this.settingsHandler());
      el.createDiv({ cls: 'r2p-hint', text: '붙여넣은 내용은 회의 노트의 "추가 분석"에 이미 저장되었습니다.' });
      const retry = el.createEl('button', { text: '다시 분석', cls: 'mod-cta' });
      retry.addEventListener('click', () => void this.retry());
      return;
    }
    const a = this.advice;
    el.createDiv({ cls: 'r2p-prose', text: a.prose });
    if (note) el.createDiv({ cls: 'r2p-hint', text: note });

    if (a.changes.length === 0) {
      el.createDiv({ cls: 'r2p-hint', text: '제안된 반영 항목이 없습니다.' });
    } else {
      el.createEl('h4', { text: '반영 제안 (선택한 항목만 반영됩니다)' });
      const list = el.createDiv({ cls: 'r2p-changes' });
      for (const c of a.changes) {
        const row = list.createDiv({ cls: 'r2p-change' });
        const label = row.createEl('label');
        const cb = label.createEl('input', { type: 'checkbox' });
        cb.checked = this.checked.has(c.id);
        cb.disabled = this.applied;
        cb.addEventListener('change', () => {
          if (cb.checked) this.checked.add(c.id);
          else this.checked.delete(c.id);
          applyBtn.disabled = this.checked.size === 0 || this.busy || this.applied;
        });
        label.createSpan({ text: ` ${c.label}` });
        if (c.rationale) row.createDiv({ cls: 'r2p-hint', text: c.rationale });
        for (const ev of c.evidence) {
          const ts = ev.timestamp !== null ? `[${formatHms(ev.timestamp)}] ` : '';
          row.createDiv({ cls: 'r2p-hint', text: `${ev.verified ? '✓' : '?'} ${ts}"${ev.quote}"${ev.verified ? '' : ' (전사에서 확인하지 못함)'}` });
        }
      }
    }
    if (a.dropped.length > 0) {
      el.createDiv({ cls: 'r2p-hint', text: `검증을 통과하지 못한 제안 ${a.dropped.length}건은 제외했습니다.` });
    }

    const follow = el.createDiv({ cls: 'r2p-field' });
    follow.createEl('label', { text: '추가 지시 (조언을 다시 받으려면)' });
    const input = follow.createEl('input', { type: 'text', placeholder: '예: 이건 결정이 아니라 의견이야' });
    const redo = follow.createEl('button', { text: '다시 분석' });
    redo.disabled = this.applied;
    redo.addEventListener('click', () => void this.revise(input.value));

    const footer = el.createDiv({ cls: 'r2p-buttons r2p-footer' });
    const applyBtn = footer.createEl('button', { text: '선택한 항목 반영', cls: 'mod-cta' });
    applyBtn.disabled = this.checked.size === 0 || this.busy || this.applied;
    applyBtn.addEventListener('click', () => void this.apply());
  }

  private settingsHandler(): Partial<Record<ErrorAction, () => void>> {
    return this.onOpenSettings ? { 'open-settings': this.onOpenSettings } : {};
  }

  private async retry(): Promise<void> {
    this.el.empty();
    this.el.createDiv({ text: '분석 중…' });
    try {
      this.advice = await adviseAttached(this.getDeps(), this.meetingPath, this.analysisId);
      this.adviceError = null;
    } catch (e) {
      this.adviceError = friendlyError(e);
    }
    this.render();
  }

  private async revise(instruction: string): Promise<void> {
    if (!this.advice) return;
    if (instruction.trim() === '') {
      new Notice('추가 지시를 입력해 주세요.');
      return;
    }
    const prev = this.advice;
    this.el.empty();
    this.el.createDiv({ text: '다시 분석 중…' });
    try {
      this.advice = await reviseAdviceFor(this.getDeps(), prev, instruction);
      this.checked.clear();
      this.render();
    } catch (e) {
      this.advice = prev;
      this.render(`다시 분석 실패: ${errorText(e)}`);
    }
  }

  private async apply(): Promise<void> {
    if (!this.advice || this.checked.size === 0 || this.busy) return;
    this.busy = true;
    try {
      const r = await applyAdvice(this.getDeps(), this.advice, [...this.checked]);
      this.applied = true;
      const skipped = r.skipped.length > 0 ? `, 건너뜀 ${r.skipped.length}건 (${r.skipped.map((s) => s.reason).join('; ')})` : '';
      const warn = r.warnings.length > 0 ? ` / ${r.warnings.join('; ')}` : '';
      const msg = `반영 ${r.applied.length}건${skipped}${warn}`;
      new Notice(msg);
      this.render(msg);
    } catch (e) {
      noticeError('반영 실패', e);
    } finally {
      this.busy = false;
    }
  }
}

/** Paste an answer from ChatGPT/Claude, store it, and review the advice. */
export class PasteAnswerModal extends Modal {
  private textEl!: HTMLTextAreaElement;
  private sourceEl!: HTMLSelectElement;
  private questionEl!: HTMLInputElement;
  private resultEl!: HTMLElement;
  private btn!: HTMLButtonElement;
  private footerEl!: HTMLElement;

  constructor(
    app: App,
    private readonly getDeps: () => AppDeps,
    private readonly meetingPath: string,
    private readonly onOpenSettings?: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('GPT 답변 붙여넣기');
    const box = contentEl.createDiv({ cls: 'r2p-field' });
    box.createEl('label', { text: '붙여넣을 답변' });
    this.textEl = box.createEl('textarea', { cls: 'r2p-textarea', attr: { rows: '10', placeholder: '클립보드를 읽지 못하면 여기에 직접 붙여넣으세요' } });
    void readClipboard().then((t) => {
      if (t && this.textEl.value === '') this.textEl.value = t;
    });
    const src = contentEl.createDiv({ cls: 'r2p-field' });
    src.createEl('label', { text: '출처' });
    this.sourceEl = src.createEl('select');
    for (const [v, t] of [['chatgpt', 'ChatGPT'], ['claude', 'Claude'], ['other', '기타']]) this.sourceEl.createEl('option', { value: v, text: t });
    const q = contentEl.createDiv({ cls: 'r2p-field' });
    q.createEl('label', { text: '질문 (선택)' });
    this.questionEl = q.createEl('input', { type: 'text', placeholder: '이 답변을 얻기 위해 물어본 내용' });
    this.footerEl = contentEl.createDiv({ cls: 'r2p-buttons' });
    this.btn = this.footerEl.createEl('button', { text: '저장하고 분석', cls: 'mod-cta' });
    this.btn.addEventListener('click', () => void this.run());
    this.resultEl = contentEl.createDiv({ cls: 'r2p-result' });
  }

  private async run(): Promise<void> {
    const text = this.textEl.value;
    if (text.trim() === '') {
      new Notice('붙여넣을 내용이 비어 있습니다.');
      return;
    }
    this.btn.disabled = true;
    this.textEl.disabled = true;
    this.resultEl.empty();
    this.resultEl.createDiv({ text: '저장하고 분석 중…' });
    try {
      const r = await pasteAnswer(this.getDeps(), {
        meetingPath: this.meetingPath,
        text,
        origin: { kind: 'pasted', source: this.sourceEl.value as 'chatgpt' | 'claude' | 'other', label: null },
        question: this.questionEl.value.trim() || null,
        model: null,
      });
      new Notice('추가 분석으로 저장했습니다.');
      this.resultEl.empty();
      this.footerEl.addClass('r2p-hidden');
      new AdviceSection(this.resultEl, this.getDeps, this.meetingPath, r.entry.id, r, this.onOpenSettings);
    } catch (e) {
      this.resultEl.empty();
      this.resultEl.createEl('h5', { text: '저장 실패' });
      renderError(this.resultEl, e, this.onOpenSettings ? { 'open-settings': this.onOpenSettings } : {});
      this.btn.disabled = false;
      this.textEl.disabled = false;
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Ask a question about the meeting with a chosen model; the answer can be stored and advised like a pasted one. */
export class AskModal extends Modal {
  private questionEl!: HTMLTextAreaElement;
  private scopeEl!: HTMLSelectElement;
  private modelEl!: HTMLSelectElement;
  private customEl!: HTMLInputElement;
  private btn!: HTMLButtonElement;
  private resultEl!: HTMLElement;

  constructor(
    app: App,
    private readonly getDeps: () => AppDeps,
    private readonly meetingPath: string,
    private readonly onOpenSettings?: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.modalEl.addClass('r2p-modal');
    const llm = this.getDeps().settings.llm;
    this.titleEl.setText('회의에 대해 질문하기');
    const q = contentEl.createDiv({ cls: 'r2p-field' });
    q.createEl('label', { text: '질문' });
    this.questionEl = q.createEl('textarea', { cls: 'r2p-textarea', attr: { rows: '4' } });
    const s = contentEl.createDiv({ cls: 'r2p-field' });
    s.createEl('label', { text: '참고 범위' });
    this.scopeEl = s.createEl('select');
    this.scopeEl.createEl('option', { value: 'summary', text: '정리본' });
    this.scopeEl.createEl('option', { value: 'transcript', text: '전사 전문' });
    const m = contentEl.createDiv({ cls: 'r2p-field' });
    m.createEl('label', { text: '모델' });
    this.modelEl = m.createEl('select');
    const models = [...new Set([llm.adviseModel, llm.summarizeModel, llm.lightModel].filter((x) => x.trim() !== ''))];
    for (const id of models) this.modelEl.createEl('option', { value: id, text: id });
    this.modelEl.createEl('option', { value: '__custom__', text: '직접 입력…' });
    this.customEl = m.createEl('input', { type: 'text', placeholder: '모델 ID (예: claude-... 또는 gpt-...)' });
    this.customEl.addClass('r2p-hidden');
    this.modelEl.addEventListener('change', () => this.customEl.toggleClass('r2p-hidden', this.modelEl.value !== '__custom__'));
    const footer = contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    this.btn = footer.createEl('button', { text: '질문', cls: 'mod-cta' });
    this.btn.addEventListener('click', () => void this.run());
    this.resultEl = contentEl.createDiv({ cls: 'r2p-result' });
  }

  private model(): string {
    return this.modelEl.value === '__custom__' ? this.customEl.value.trim() : this.modelEl.value;
  }

  private async run(): Promise<void> {
    const question = this.questionEl.value.trim();
    if (question === '') {
      new Notice('질문을 입력해 주세요.');
      return;
    }
    const model = this.model();
    if (model === '') {
      new Notice('모델 ID를 입력해 주세요.');
      return;
    }
    this.btn.disabled = true;
    this.resultEl.empty();
    this.resultEl.createDiv({ text: '답변을 기다리는 중…' });
    try {
      const a = await askMeeting(this.getDeps(), {
        meetingPath: this.meetingPath,
        question,
        scope: this.scopeEl.value as AskScope,
        model,
      });
      this.showAnswer(a);
    } catch (e) {
      this.resultEl.empty();
      this.resultEl.createEl('h5', { text: '질문 실패' });
      renderError(this.resultEl, e, this.onOpenSettings ? { 'open-settings': this.onOpenSettings } : {});
    } finally {
      this.btn.disabled = false;
    }
  }

  private showAnswer(a: AskResult): void {
    const el = this.resultEl;
    el.empty();
    el.createEl('h4', { text: `답변 (${a.model})` });
    el.createDiv({ cls: 'r2p-prose', text: a.answer });
    const row = el.createDiv({ cls: 'r2p-buttons' });
    const copy = row.createEl('button', { text: '답변 복사' });
    copy.addEventListener('click', () => void writeClipboard(a.answer).then((ok) => new Notice(ok ? '답변을 복사했습니다.' : '복사하지 못했습니다.')));
    const attach = row.createEl('button', { text: '추가 분석으로 저장하고 조언 받기', cls: 'mod-cta' });
    const adviceEl = el.createDiv({ cls: 'r2p-result' });
    attach.addEventListener('click', () => {
      attach.disabled = true;
      adviceEl.setText('저장하고 분석 중…');
      void attachAsked(this.getDeps(), this.meetingPath, a).then(
        (r) => {
          adviceEl.empty();
          new Notice('추가 분석으로 저장했습니다.');
          new AdviceSection(adviceEl, this.getDeps, this.meetingPath, r.entry.id, r, this.onOpenSettings);
        },
        (e) => {
          adviceEl.empty();
          adviceEl.createEl('h5', { text: '저장 실패' });
          renderError(adviceEl, e, this.onOpenSettings ? { 'open-settings': this.onOpenSettings } : {});
          attach.disabled = false;
        },
      );
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** List speaker labels with sample utterances and let the user type the real names. */
export class SpeakersModal extends Modal {
  private inputs = new Map<string, HTMLInputElement>();

  constructor(
    app: App,
    private readonly getDeps: () => AppDeps,
    private readonly meetingPath: string,
    private readonly onOpenSettings?: () => void,
    private readonly onSaved?: (path: string) => void,
    /** People in picker order (this meeting, frequent, rest): shown as chips and as typing suggestions. */
    private readonly suggest?: () => Promise<string[]>,
    /** Called after a save with the transcript as it was and the labels renamed (for the hidden edit log). */
    private readonly onRenamed?: (before: Transcript, renamed: Record<string, string>) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('화자 이름 지정');
    const { contentEl } = this;
    contentEl.createDiv({ text: '불러오는 중…' });
    void Promise.all([loadSpeakers(this.getDeps(), this.meetingPath), this.suggest ? this.suggest().catch(() => []) : Promise.resolve([] as string[])]).then(
      ([speakers, names]) => this.render(speakers, names),
      (e) => {
        contentEl.empty();
        renderError(contentEl, e, this.onOpenSettings ? { 'open-settings': this.onOpenSettings } : {});
      },
    );
  }

  private render(speakers: SpeakerInfo[], names: string[] = []): void {
    const { contentEl } = this;
    contentEl.empty();
    if (speakers.length === 0) {
      contentEl.createDiv({ text: '이름을 지정할 화자가 없습니다.' });
      return;
    }
    contentEl.createDiv({ cls: 'r2p-hint', text: '저장하면 전사 노트와 회의·프로젝트 노트의 화자 표기가 함께 바뀝니다. 비워 두면 그대로 둡니다.' });
    for (const sp of speakers) {
      const box = contentEl.createDiv({ cls: 'r2p-speaker' });
      box.createEl('strong', { text: `${sp.label} (${sp.utterances}회 발언)` });
      for (const s of sp.samples) box.createDiv({ cls: 'r2p-hint', text: `[${formatHms(s.startSec)}] ${s.text}` });
      const input = box.createEl('input', { type: 'text', placeholder: '실제 이름' });
      this.inputs.set(sp.label, input);
      if (names.length > 0) {
        const id = `r2p-spk-${sp.label.replace(/\W/g, '')}-${Math.random().toString(36).slice(2, 6)}`;
        input.setAttribute('list', id);
        const list = box.createEl('datalist', { attr: { id } });
        for (const n of names) list.createEl('option', { attr: { value: n } });
        const chips = box.createDiv({ cls: 'r2p-name-chips' });
        for (const n of names.slice(0, PERSON_RANK.chipCount)) {
          chips.createEl('button', { text: n, cls: 'r2p-name-chip' }).addEventListener('click', () => {
            input.value = n;
            input.focus();
          });
        }
      }
    }
    const footer = contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    const save = footer.createEl('button', { text: '저장', cls: 'mod-cta' });
    save.addEventListener('click', () => {
      const names: Record<string, string> = {};
      for (const [label, input] of this.inputs) names[label] = input.value;
      save.disabled = true;
      /* The transcript as it is BEFORE the rename, for the hidden log (read first, never blocks the save). */
      const before = this.onRenamed ? loadMeeting(this.getDeps(), this.meetingPath).then((m) => m.transcript, () => null) : Promise.resolve(null);
      void before.then((t) => assignSpeakers(this.getDeps(), this.meetingPath, names).then((r) => ({ r, t }))).then(
        ({ r, t }) => {
          try {
            if (t && Object.keys(r.renamed).length > 0) this.onRenamed?.(t, r.renamed);
          } catch {
            /* the log never gets in the way */
          }
          const n = Object.keys(r.renamed).length;
          const base = n === 0 ? '변경할 이름이 없습니다.' : `화자 ${n}명의 이름을 바꿨습니다.${r.peopleCreated.length ? ` 인물 노트 ${r.peopleCreated.length}개 생성` : ''}${peopleTrashedText(r.peopleTrashed)}`;
          new Notice(r.warnings.length > 0 ? `${base} ${r.warnings.join(' ')}` : base, r.warnings.length > 0 ? 10000 : undefined);
          this.close();
          if (n > 0) this.onSaved?.(this.meetingPath);
        },
        (e) => {
          noticeError('저장 실패', e);
          save.disabled = false;
        },
      );
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Copy part of the transcript: chosen speakers or a time range. */
export class CopyPartModal extends Modal {
  constructor(
    app: App,
    private readonly getDeps: () => AppDeps,
    private readonly meetingPath: string,
    private readonly onOpenSettings?: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('전사 일부 복사');
    const { contentEl } = this;
    contentEl.createDiv({ text: '불러오는 중…' });
    void loadMeeting(this.getDeps(), this.meetingPath).then(
      ({ transcript }) => this.render(transcript ? listSpeakers(transcript).map((s) => s.label) : []),
      (e) => {
        contentEl.empty();
        renderError(contentEl, e, this.onOpenSettings ? { 'open-settings': this.onOpenSettings } : {});
      },
    );
  }

  private render(speakers: string[]): void {
    const { contentEl } = this;
    contentEl.empty();
    const mode = contentEl.createDiv({ cls: 'r2p-field' });
    mode.createEl('label', { text: '복사 기준' });
    const sel = mode.createEl('select');
    sel.createEl('option', { value: 'range', text: '시간 범위' });
    sel.createEl('option', { value: 'speakers', text: '화자별' });

    const range = contentEl.createDiv({ cls: 'r2p-field' });
    range.createEl('label', { text: '시작 – 끝 (mm:ss 또는 hh:mm:ss, 끝을 비우면 마지막까지)' });
    const from = range.createEl('input', { type: 'text', placeholder: '00:00' });
    const to = range.createEl('input', { type: 'text', placeholder: '끝' });

    const spk = contentEl.createDiv({ cls: 'r2p-field r2p-hidden' });
    spk.createEl('label', { text: '화자 선택' });
    const boxes = new Map<string, HTMLInputElement>();
    for (const s of speakers) {
      const l = spk.createEl('label', { cls: 'r2p-check' });
      boxes.set(s, l.createEl('input', { type: 'checkbox' }));
      l.createSpan({ text: ` ${s}` });
    }
    sel.addEventListener('change', () => {
      range.toggleClass('r2p-hidden', sel.value !== 'range');
      spk.toggleClass('r2p-hidden', sel.value !== 'speakers');
    });

    const btn = contentEl.createEl('button', { text: '복사', cls: 'mod-cta' });
    btn.addEventListener('click', () => {
      let kind: ClipboardKind;
      if (sel.value === 'range') {
        const f = parseTimeInput(from.value) ?? 0;
        const t = parseTimeInput(to.value) ?? Number.MAX_SAFE_INTEGER;
        if (to.value.trim() !== '' && parseTimeInput(to.value) === null) {
          new Notice('끝 시간 형식이 올바르지 않습니다.');
          return;
        }
        kind = { kind: 'transcript-range', fromSec: f, toSec: t };
      } else {
        const chosen = [...boxes].filter(([, b]) => b.checked).map(([s]) => s);
        if (chosen.length === 0) {
          new Notice('화자를 하나 이상 선택해 주세요.');
          return;
        }
        kind = { kind: 'transcript-speakers', speakers: chosen };
      }
      btn.disabled = true;
      void copyForGpt(this.getDeps(), this.meetingPath, kind).then(
        async (text) => {
          const ok = await writeClipboard(text);
          new Notice(ok ? `전사 일부를 복사했습니다 (${text.length.toLocaleString()}자)` : '클립보드에 복사하지 못했습니다.');
          if (ok) this.close();
          else btn.disabled = false;
        },
        (e) => {
          noticeError('복사 실패', e);
          btn.disabled = false;
        },
      );
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
