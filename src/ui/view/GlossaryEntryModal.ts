import { Modal } from 'obsidian';
import { deleteGlossaryEntry, saveGlossaryEntry } from '../../app/glossary';
import { recordingVault } from '../../app/undo';
import { GLOSSARY_CATEGORIES, validateGlossaryTerm, validateGlossaryVariant, type GlossaryCategory, type GlossaryEntry } from '../../glossary/model';
import { confirmModal } from '../ConfirmModal';
import { noticeError, offerUndo } from '../util';
import { openBackfill } from './BackfillModal';
import type { ViewHost } from './types';

function parseVariants(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,，、\n]/)) {
    const v = raw.trim();
    if (v !== '' && !out.includes(v)) out.push(v);
  }
  return out;
}

class GlossaryEntryModal extends Modal {
  private category: GlossaryCategory | null;
  private busy = false;
  private termInput!: HTMLInputElement;
  private variantInput!: HTMLInputElement;
  private noteInput!: HTMLInputElement;
  private catEl!: HTMLElement;
  private errEl!: HTMLElement;

  constructor(
    private readonly host: ViewHost,
    private readonly entry: GlossaryEntry | null,
    private readonly onDone: () => void,
  ) {
    super(host.app);
    this.category = entry?.category ?? null;
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(this.entry ? '용어 고치기' : '용어 추가');
    const c = this.contentEl;
    c.createDiv({ cls: 'r2p-fix-label', text: '바른 표기' });
    this.termInput = c.createEl('input', { type: 'text', cls: 'r2p-prompt-input', attr: { 'aria-label': '바른 표기' } });
    this.termInput.value = this.entry?.term ?? '';
    c.createDiv({ cls: 'r2p-fix-label', text: '분류' });
    this.catEl = c.createDiv({ cls: 'r2p-fix-cats' });
    c.createDiv({ cls: 'r2p-fix-label', text: '틀린 표기' });
    this.variantInput = c.createEl('input', { type: 'text', cls: 'r2p-prompt-input', attr: { 'aria-label': '틀린 표기' } });
    this.variantInput.value = this.entry?.variants.join(', ') ?? '';
    c.createDiv({ cls: 'r2p-hint', text: '쉼표로 구분합니다.' });
    c.createDiv({ cls: 'r2p-fix-label', text: '메모' });
    this.noteInput = c.createEl('input', { type: 'text', cls: 'r2p-prompt-input', attr: { 'aria-label': '메모' } });
    this.noteInput.value = this.entry?.note ?? '';
    this.errEl = c.createDiv({ cls: 'r2p-fix-error' });

    for (const inp of [this.termInput, this.variantInput, this.noteInput]) {
      inp.addEventListener('input', () => this.errEl.setText(''));
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          void this.save();
        }
      });
    }

    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.close());
    if (this.entry) {
      const e = this.entry;
      bar.createEl('button', { text: '삭제', cls: 'mod-warning' }).addEventListener('click', () => void this.remove());
      if (e.variants.length > 0) {
        bar.createEl('button', { text: '기존 회의에 적용' }).addEventListener('click', () => {
          this.close();
          openBackfill(this.host, e.variants.map((wrong) => ({ wrong, right: e.term })));
        });
      }
    }
    bar.createEl('button', { text: '저장', cls: 'mod-cta' }).addEventListener('click', () => void this.save());
    this.paintCats();
    window.setTimeout(() => this.termInput.focus(), 50);
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private paintCats(): void {
    this.catEl.empty();
    const options: (GlossaryCategory | null)[] = [...GLOSSARY_CATEGORIES, null];
    for (const cat of options) {
      const b = this.catEl.createEl('button', { cls: 'r2p-fix-chip', text: cat ?? '없음', attr: { type: 'button', 'aria-pressed': String(this.category === cat) } });
      b.toggleClass('is-selected', this.category === cat);
      b.addEventListener('click', () => {
        this.category = cat;
        this.paintCats();
      });
    }
  }

  private async save(): Promise<void> {
    if (this.busy) return;
    const term = this.termInput.value.trim();
    const variants = parseVariants(this.variantInput.value);
    const msg = validateGlossaryTerm(term) ?? variants.map((v) => validateGlossaryVariant(v, term)).find((m) => m !== null) ?? null;
    if (msg) {
      this.errEl.setText(msg);
      return;
    }
    this.busy = true;
    const rec = recordingVault(this.host.buildDeps().vault);
    const deps = { ...this.host.buildDeps(), vault: rec.vault };
    try {
      const note = this.noteInput.value.trim();
      const r = await saveGlossaryEntry(
        deps,
        { term, category: this.category, variants, note: note === '' ? null : note },
        this.entry ? 'replace' : 'merge',
        this.entry?.term,
      );
      let text = '용어집을 고쳤습니다.';
      for (const m of r.moved) text += ` ‘${m.variant}’를 ‘${m.from}’에서 ‘${term}’로 옮겼습니다.`;
      this.close();
      offerUndo(this.host, rec.take('용어집', Date.now()), text);
      this.onDone();
    } catch (e) {
      this.busy = false;
      this.errEl.setText(e instanceof Error ? e.message : String(e));
    }
  }

  private async remove(): Promise<void> {
    const e = this.entry;
    if (!e || this.busy) return;
    const ok = await confirmModal(this.host.app, {
      title: '용어 빼기',
      body: `‘${e.term}’을(를) 용어집에서 뺍니다. 이미 고친 회의는 그대로입니다.`,
      ok: '빼기',
      cancel: '취소',
      danger: true,
    });
    if (!ok) return;
    this.busy = true;
    const rec = recordingVault(this.host.buildDeps().vault);
    try {
      await deleteGlossaryEntry({ ...this.host.buildDeps(), vault: rec.vault }, e.term);
      this.close();
      offerUndo(this.host, rec.take('용어집', Date.now()), '용어집을 고쳤습니다.');
      this.onDone();
    } catch (err) {
      this.busy = false;
      noticeError('용어를 빼지 못했습니다', err);
    }
  }
}

export function openGlossaryEntry(host: ViewHost, entry: GlossaryEntry | null, onDone: () => void): void {
  new GlossaryEntryModal(host, entry, onDone).open();
}
