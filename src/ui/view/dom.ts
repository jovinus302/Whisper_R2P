import { Platform, setIcon, setTooltip } from 'obsidian';

export function iconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
  onClick: (e: MouseEvent) => void,
  cls?: string,
): HTMLButtonElement {
  const b = parent.createEl('button', { cls: ['r2p-iconbtn', 'clickable-icon', ...(cls ? [cls] : [])], attr: { 'aria-label': label, type: 'button' } });
  setIcon(b, icon);
  if (!Platform.isMobile) setTooltip(b, label);
  b.addEventListener('click', onClick);
  return b;
}

export function textButton(
  parent: HTMLElement,
  text: string,
  onClick: (e: MouseEvent) => void,
  o: { cta?: boolean; icon?: string; cls?: string } = {},
): HTMLButtonElement {
  const classes: string[] = [];
  if (o.cta) classes.push('mod-cta');
  if (o.cls) classes.push(o.cls);
  const b = parent.createEl('button', { cls: classes, attr: { type: 'button' } });
  if (o.icon) setIcon(b.createSpan({ cls: 'r2p-btn-icon' }), o.icon);
  b.createSpan({ text });
  b.addEventListener('click', onClick);
  return b;
}

export function pill(parent: HTMLElement, text: string, variant?: 'accent' | 'muted' | 'warn' | 'error'): HTMLElement {
  return parent.createSpan({ cls: variant ? ['r2p-pill', `is-${variant}`] : 'r2p-pill', text });
}

/** Returns the section body. */
export function section(parent: HTMLElement, title: string, o: { icon?: string; cls?: string } = {}): HTMLElement {
  const s = parent.createDiv({ cls: o.cls ? ['r2p-section', o.cls] : 'r2p-section' });
  const t = s.createDiv({ cls: 'r2p-section-title' });
  if (o.icon) setIcon(t.createSpan(), o.icon);
  t.createSpan({ text: title });
  return s.createDiv({ cls: 'r2p-section-body' });
}

export function emptyState(parent: HTMLElement, text: string, sub?: string): HTMLElement {
  const e = parent.createDiv({ cls: 'r2p-empty-hero' });
  e.createDiv({ cls: 'r2p-empty-title', text });
  if (sub) e.createDiv({ cls: 'r2p-empty-sub', text: sub });
  return e;
}

/** Enter/Space activate a role=button element. */
export function activateOnKey(el: HTMLElement, fn: () => void): void {
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  });
}
