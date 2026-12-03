import { Modal, Notice } from 'obsidian';
import { loadGlossary } from '../../app/glossary';
import { loadMeeting } from '../../app/meeting';
import { fixTermsInMeeting, previewTermFix, type TermFixPreview } from '../../app/termFix';
import { listProjects } from '../../context';
import {
  GLOSSARY_CATEGORIES,
  termKey,
  validateGlossaryTerm,
  validateGlossaryVariant,
  validateVariantShape,
  type GlossaryCategory,
  type GlossaryEntry,
} from '../../glossary/model';
import { listPeople, normalizeForCompare, normalizeRoot } from '../../vault';
import { defaultCategory, previewSentence, selectionFromTokens, suggestTerms, tokenize, type Token } from '../logic/fixTerm';
import { noticeError, noticeWithAction, offerUndo } from '../util';
import { openBackfill } from './BackfillModal';
import type { ViewHost } from './types';

export interface FixTermOptions {
  meetingPath: string;
  /** The text of the tapped utterance, or null (menu entry). */
  utterance: string | null;
  /** The text the user selected, or null. */
  selected: string | null;
  project: string | null;
  /** Runs after a successful fix (reload the meeting view). */
  onDone?: () => void;
}

const PREVIEW_DEBOUNCE_MS = 300;

class FixTermModal extends Modal {
  private wrong: string;
  private right = '';
  private mode: 'meeting' | 'remember' = 'remember';
  private category: GlossaryCategory | null = null;
  private categoryTouched = false;
  private preview: TermFixPreview | null = null;
  private seq = 0;
  private timer: number | null = null;
  private busy = false;

  private entries: GlossaryEntry[] = [];
  private extra: { term: string; source: string }[] = [];
  private people: string[] = [];
  private projects: string[] = [];
  private speakers = new Set<string>();

  private tokens: Token[] = [];
  private tokenSel: [number, number] | null = null;
  private chipEls: HTMLElement[] = [];

  private wrongInput!: HTMLInputElement;
  private rightInput!: HTMLInputElement;
  private suggestEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private catEl!: HTMLElement;
  private previewEl!: HTMLElement;
  private okBtn!: HTMLButtonElement;

  constructor(
    private readonly host: ViewHost,
    private readonly o: FixTermOptions,
  ) {
    super(host.app);
    this.wrong = o.selected ?? '';
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('용어 고치기');
    const c = this.contentEl;

    if (this.o.utterance !== null) {
      c.createDiv({ cls: 'r2p-hint', text: '발언에서 틀린 부분을 누르세요' });
      this.tokens = tokenize(this.o.utterance);
      const box = c.createDiv({ cls: 'r2p-fix-tokens' });
      this.chipEls = this.tokens.map((t, i) => {
        const b = box.createEl('button', { cls: 'r2p-fix-token', text: t.text, attr: { type: 'button' } });
        b.addEventListener('click', () => this.tapToken(i));
        return b;
      });
    }

    c.createDiv({ cls: 'r2p-fix-label', text: '틀린 표기' });
    this.wrongInput = c.createEl('input', { type: 'text', cls: 'r2p-prompt-input', attr: { 'aria-label': '틀린 표기' } });
    this.wrongInput.value = this.wrong;
    this.wrongInput.addEventListener('input', () => {
      this.wrong = this.wrongInput.value;
      this.tokenSel = null;
      this.paintTokens();
      this.changed();
    });

    c.createDiv({ cls: 'r2p-fix-label', text: '바른 표기' });
    this.rightInput = c.createEl('input', { type: 'text', cls: 'r2p-prompt-input', attr: { placeholder: '예: R2P 미팅노트', 'aria-label': '바른 표기' } });
    this.rightInput.addEventListener('input', () => {
      this.right = this.rightInput.value;
      this.changed();
    });
    this.suggestEl = c.createDiv({ cls: 'r2p-fix-suggest' });
    this.hintEl = c.createDiv({ cls: 'r2p-hint' });

    for (const inp of [this.wrongInput, this.rightInput]) {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          void this.submit();
        }
      });
    }

    const modeBox = c.createDiv({ cls: 'r2p-fix-scope', attr: { role: 'radiogroup', 'aria-label': '적용 범위' } });
    for (const [value, label] of [
      ['meeting', '이 회의만'],
      ['remember', '이 회의 + 용어집에 기억'],
    ] as const) {
      const row = modeBox.createEl('label', { cls: 'r2p-fix-radio' });
      const r = row.createEl('input', { type: 'radio', attr: { name: 'r2p-fix-scope' } });
      r.checked = this.mode === value;
      row.createSpan({ text: label });
      r.addEventListener('change', () => {
        this.mode = value;
        this.changed();
      });
    }

    this.catEl = c.createDiv({ cls: 'r2p-fix-cats' });
    this.previewEl = c.createDiv({ cls: 'r2p-fix-preview', attr: { 'aria-live': 'polite' } });

    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
    this.okBtn = bar.createEl('button', { text: '고치기', cls: 'mod-cta' });
    this.okBtn.addEventListener('click', () => void this.submit());

    this.paintTokens();
    this.paint();
    void this.loadContext();
    if (this.wrong.trim() !== '') this.schedulePreview();
    window.setTimeout(() => (this.wrong.trim() === '' ? this.wrongInput : this.rightInput).focus(), 50);
  }

  onClose(): void {
    this.seq++;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.contentEl.empty();
  }

  private async loadContext(): Promise<void> {
    const deps = this.host.buildDeps();
    const root = normalizeRoot(this.host.settings.rootFolder);
    try {
      this.entries = (await loadGlossary(deps)).parsed.entries;
    } catch {
      this.entries = [];
    }
    try {
      this.projects = await listProjects(deps.vault, root);
    } catch {
      this.projects = [];
    }
    try {
      this.people = await listPeople(deps.vault, root);
    } catch {
      this.people = [];
    }
    try {
      const m = await loadMeeting(deps, this.o.meetingPath);
      for (const u of m.transcript?.utterances ?? []) if (u.speaker) this.speakers.add(normalizeForCompare(u.speaker));
    } catch {
      /* the speaker check is best effort */
    }
    this.extra = [
      ...this.projects.map((term) => ({ term, source: '프로젝트' })),
      ...this.people.map((term) => ({ term, source: '사람' })),
    ];
    // a wrong spelling that is already in the glossary: take its right form
    const known = this.knownVariant();
    if (known && this.right.trim() === '') {
      this.right = known.term;
      this.rightInput.value = known.term;
    }
    if (!this.categoryTouched) this.category = defaultCategory(this.right, this.people);
    this.paint();
    this.schedulePreview();
  }

  private knownVariant(): GlossaryEntry | null {
    const k = termKey(this.wrong);
    if (k === '') return null;
    return this.entries.find((e) => e.variants.some((v) => termKey(v) === k)) ?? null;
  }

  // ---------------------------------------------------------------- tokens

  private tapToken(i: number): void {
    if (this.o.utterance === null) return;
    if (this.tokenSel === null || this.tokenSel[0] !== this.tokenSel[1]) this.tokenSel = [i, i];
    else this.tokenSel = [Math.min(this.tokenSel[0], i), Math.max(this.tokenSel[0], i)];
    this.wrong = selectionFromTokens(this.o.utterance, this.tokens, this.tokenSel[0], this.tokenSel[1]);
    this.wrongInput.value = this.wrong;
    this.paintTokens();
    this.changed();
  }

  private paintTokens(): void {
    this.chipEls.forEach((el, i) => {
      const on = this.tokenSel !== null && i >= this.tokenSel[0] && i <= this.tokenSel[1];
      el.toggleClass('is-selected', on);
      el.setAttr('aria-pressed', String(on));
    });
  }

  // ---------------------------------------------------------------- state

  private validation(): string | null {
    const wrong = this.wrong.trim();
    const right = this.right.trim();
    if (wrong === '') return null; // nothing typed yet: no message, the button stays disabled
    if (this.speakers.has(normalizeForCompare(wrong))) return '화자 이름은 ‘화자 이름 바꾸기’로 고쳐 주세요.';
    if (this.mode === 'remember') {
      if (right === '') return null;
      return validateGlossaryTerm(right) ?? validateGlossaryVariant(wrong, right);
    }
    const shape = validateVariantShape(wrong);
    if (shape) return shape;
    if (right === '') return null;
    if (wrong === right) return '틀린 표기와 바른 표기가 같습니다.';
    return validateGlossaryTerm(right);
  }

  private canSubmit(): boolean {
    return !this.busy && this.wrong.trim() !== '' && this.right.trim() !== '' && this.validation() === null;
  }

  private changed(): void {
    if (!this.categoryTouched) this.category = defaultCategory(this.right, this.people);
    this.preview = null;
    this.paint();
    this.schedulePreview();
  }

  private schedulePreview(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    const seq = ++this.seq;
    if (this.wrong.trim() === '' || this.right.trim() === '' || this.validation() !== null) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      const rule = { wrong: this.wrong.trim(), right: this.right.trim() };
      previewTermFix(this.host.buildDeps(), this.o.meetingPath, [rule])
        .then((p) => {
          if (seq !== this.seq) return; // a newer edit superseded this response
          this.preview = p;
          this.paint();
        })
        .catch(() => {
          if (seq !== this.seq) return;
          this.previewEl.setText('미리보기를 계산하지 못했습니다.');
        });
    }, PREVIEW_DEBOUNCE_MS);
  }

  private paint(): void {
    // suggestions
    this.suggestEl.empty();
    for (const s of suggestTerms(this.wrong, this.entries, this.extra)) {
      const b = this.suggestEl.createEl('button', { cls: 'r2p-fix-chip', text: `${s.term} · ${s.source}`, attr: { type: 'button' } });
      b.addEventListener('click', () => {
        this.right = s.term;
        this.rightInput.value = s.term;
        this.changed();
      });
    }
    // hints
    this.hintEl.empty();
    const known = this.knownVariant();
    if (known) this.hintEl.createDiv({ text: `용어집에 ‘${known.term}’의 틀린 표기로 이미 있습니다.` });
    const rk = normalizeForCompare(this.right);
    const proj = rk === '' ? undefined : this.projects.find((p) => normalizeForCompare(p) === rk && p !== this.right.trim());
    if (proj) this.hintEl.createDiv({ text: `프로젝트 이름은 ‘${proj}’입니다. 같은 표기로 맞추면 분류에도 도움이 됩니다.` });
    // category (remember only)
    this.catEl.empty();
    this.catEl.toggleClass('r2p-hidden', this.mode !== 'remember');
    if (this.mode === 'remember') {
      this.catEl.createSpan({ cls: 'r2p-fix-label', text: '분류' });
      const options: (GlossaryCategory | null)[] = [...GLOSSARY_CATEGORIES, null];
      for (const cat of options) {
        const b = this.catEl.createEl('button', { cls: 'r2p-fix-chip', text: cat ?? '없음', attr: { type: 'button', 'aria-pressed': String(this.category === cat) } });
        b.toggleClass('is-selected', this.category === cat);
        b.addEventListener('click', () => {
          this.category = cat;
          this.categoryTouched = true;
          this.paint();
        });
      }
    }
    // preview / validation
    this.previewEl.empty();
    const msg = this.validation();
    if (msg) {
      this.previewEl.createDiv({ cls: 'r2p-fix-error', text: msg });
    } else {
      this.previewEl.setText(previewSentence(this.preview, this.mode, this.wrong.trim(), this.right.trim()));
    }
    this.okBtn.disabled = !this.canSubmit();
  }

  // ---------------------------------------------------------------- apply

  private async submit(): Promise<void> {
    if (!this.canSubmit()) return;
    if (this.host.runner.writesVault() || this.host.runner.targets(this.o.meetingPath)) {
      new Notice('이 회의를 처리하는 중이라 지금은 고칠 수 없습니다.');
      return;
    }
    this.busy = true;
    this.okBtn.disabled = true;
    const rule = { wrong: this.wrong.trim(), right: this.right.trim() };
    const remember = this.mode === 'remember';
    try {
      const r = await fixTermsInMeeting(this.host.buildDeps(), this.o.meetingPath, [rule], { remember: remember ? { category: this.category } : null });
      let text = r.total > 0 ? `${r.total}곳을 고쳤습니다.` : remember ? '용어집에 기억했습니다.' : '고칠 곳을 찾지 못했습니다.';
      for (const m of r.glossary?.moved ?? []) text += ` ‘${m.variant}’를 ‘${m.from}’에서 ‘${rule.right}’로 옮겼습니다.`;
      this.close();
      offerUndo(this.host, r.undo, text);
      for (const w of r.warnings) new Notice(w, 8000);
      if (remember) {
        noticeWithAction('다른 회의에도 같은 표기가 있는지 볼까요?', '확인하기', () => openBackfill(this.host, [rule]), 10000);
      }
      this.o.onDone?.();
    } catch (e) {
      this.busy = false;
      this.paint();
      noticeError('용어를 고치지 못했습니다', e);
    }
  }
}

export function openFixTerm(host: ViewHost, o: FixTermOptions): void {
  new FixTermModal(host, o).open();
}
