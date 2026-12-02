import { Modal, type App } from 'obsidian';

class ConfirmModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly o: { title: string; body: string; ok: string; cancel: string; danger?: boolean },
    private readonly done: (v: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(this.o.title);
    this.contentEl.createDiv({ cls: 'r2p-confirm-body', text: this.o.body });
    const bar = this.contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    const cancel = bar.createEl('button', { text: this.o.cancel });
    cancel.addEventListener('click', () => this.finish(false));
    const ok = bar.createEl('button', { text: this.o.ok, cls: this.o.danger ? 'mod-warning' : 'mod-cta' });
    ok.addEventListener('click', () => this.finish(true));
  }

  private finish(v: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.done(v);
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.done(false);
    }
    this.contentEl.empty();
  }
}

export function confirmModal(app: App, o: { title: string; body: string; ok: string; cancel: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => new ConfirmModal(app, o, resolve).open());
}

class PromptModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly o: { title: string; placeholder: string; initial?: string; ok: string; suggestions?: string[] },
    private readonly done: (v: string | null) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(this.o.title);
    const input = this.contentEl.createEl('input', { type: 'text', cls: 'r2p-prompt-input' });
    input.placeholder = this.o.placeholder;
    input.value = this.o.initial ?? '';
    if (this.o.suggestions && this.o.suggestions.length > 0) {
      const id = `r2p-suggest-${Math.random().toString(36).slice(2, 8)}`;
      input.setAttribute('list', id);
      const list = this.contentEl.createEl('datalist', { attr: { id } });
      for (const s of this.o.suggestions) list.createEl('option', { attr: { value: s } });
    }
    const submit = (): void => {
      const v = input.value.trim();
      this.finish(v === '' ? null : v);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    const bar = this.contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.finish(null));
    bar.createEl('button', { text: this.o.ok, cls: 'mod-cta' }).addEventListener('click', submit);
    window.setTimeout(() => input.focus(), 0);
  }

  private finish(v: string | null): void {
    if (this.settled) return;
    this.settled = true;
    this.done(v);
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.done(null);
    }
    this.contentEl.empty();
  }
}

export function promptText(
  app: App,
  o: { title: string; placeholder: string; initial?: string; ok: string; suggestions?: string[] },
): Promise<string | null> {
  return new Promise((resolve) => new PromptModal(app, o, resolve).open());
}

export interface ChoiceOption<T> {
  value: T;
  title: string;
  detail: string;
  cta?: boolean;
}

class ChoiceModal<T> extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly o: { title: string; body: string; options: ChoiceOption<T>[]; cancel: string },
    private readonly done: (v: T | null) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(this.o.title);
    this.contentEl.createDiv({ cls: 'r2p-confirm-body', text: this.o.body });
    const list = this.contentEl.createDiv({ cls: 'r2p-choice' });
    for (const opt of this.o.options) {
      const b = list.createEl('button', { cls: `r2p-choice-btn${opt.cta ? ' mod-cta' : ''}` });
      b.createSpan({ cls: 'r2p-choice-title', text: opt.title });
      b.createSpan({ cls: 'r2p-choice-detail', text: opt.detail });
      b.addEventListener('click', () => this.finish(opt.value));
    }
    const bar = this.contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: this.o.cancel }).addEventListener('click', () => this.finish(null));
  }

  private finish(v: T | null): void {
    if (this.settled) return;
    this.settled = true;
    this.done(v);
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.done(null);
    }
    this.contentEl.empty();
  }
}

export function chooseOption<T>(
  app: App,
  o: { title: string; body: string; options: ChoiceOption<T>[]; cancel: string },
): Promise<T | null> {
  return new Promise((resolve) => new ChoiceModal<T>(app, o, resolve).open());
}
