import { formatHms } from '../../vault';
import type { ChangeView } from '../logic/changeView';
import { diffLines } from '../logic/diff';

export interface CardState {
  checked: boolean;
  done: boolean;
  applied: boolean;
  skipped: string | null;
}

export interface CardExtras {
  /** Draw before/after as a line diff (AdviceView: update_state with multi-line text). */
  lineDiff: boolean;
  rationale: string | null;
  evidence: { quote: string; timestamp: number | null; verified: boolean }[];
  /** Extra warning lines (assistant provenance / reviewed note), drawn as r2p-hint is-warn. */
  warnings: string[];
}

function beforeAfter(parent: HTMLElement, before: string, after: string, badge: string | null): void {
  const pair = parent.createDiv({ cls: 'r2p-ba' });
  const b = pair.createDiv({ cls: 'r2p-before' });
  b.createDiv({ cls: 'r2p-ba-label', text: '지금' });
  b.createDiv({ cls: 'r2p-ba-text', text: before });
  const x = pair.createDiv({ cls: 'r2p-after' });
  const lab = x.createDiv({ cls: 'r2p-ba-label', text: '바뀐 뒤' });
  if (badge) lab.createSpan({ cls: 'r2p-pill is-muted', text: badge });
  x.createDiv({ cls: 'r2p-ba-text', text: after });
}

/** One approve-card (checkbox, pills, before/after or line diff, notes). Shared by the GPT tab and the assistant. */
export function renderChangeCard(
  parent: HTMLElement,
  v: ChangeView,
  s: CardState,
  x: CardExtras,
  onToggle: (checked: boolean) => void,
): { card: HTMLElement; box: HTMLInputElement } {
  const disabled = v.disabledReason !== null || s.done;
  const card = parent.createEl('label', { cls: 'r2p-change' });
  if (v.disabledReason !== null) card.addClass('is-disabled');
  if (s.applied) card.addClass('is-applied');
  const head = card.createDiv({ cls: 'r2p-change-head' });
  const box = head.createEl('input', { type: 'checkbox', cls: 'r2p-change-box', attr: { 'aria-label': `${v.title} 승인` } });
  box.checked = s.checked || s.applied;
  box.disabled = disabled;
  box.addEventListener('change', () => onToggle(box.checked));
  const titleBox = head.createDiv({ cls: 'r2p-change-title-box' });
  const kindRow = titleBox.createDiv({ cls: 'r2p-change-kindrow' });
  kindRow.createSpan({ cls: 'r2p-change-kind', text: v.kindLabel });
  if (s.applied) kindRow.createSpan({ cls: 'r2p-pill is-accent', text: '적용됨' });
  else if (s.skipped !== null) kindRow.createSpan({ cls: 'r2p-pill is-warn', text: '건너뜀' });
  else if (!s.done) kindRow.createSpan({ cls: 'r2p-change-approve', text: box.checked ? '승인됨' : '승인 안 함' });
  titleBox.createDiv({ cls: 'r2p-change-title', text: v.title });
  card.createDiv({ cls: 'r2p-change-target', text: `→ ${v.target}` });

  const body = card.createDiv({ cls: 'r2p-change-body' });
  if (v.pairs.length > 0) {
    body.addClass('has-both');
    for (const p of v.pairs) beforeAfter(body, p.before, p.after, p.badge);
  } else if (v.before !== null && v.after !== null) {
    if (x.lineDiff) {
      const diff = body.createDiv({ cls: 'r2p-diff' });
      for (const op of diffLines(v.before, v.after)) {
        if (op.op === 'same') diff.createDiv({ cls: 'r2p-diff-same', text: op.text === '' ? ' ' : op.text });
        else diff.createDiv({ cls: op.op === 'add' ? 'r2p-diff-add' : 'r2p-diff-del', text: `${op.op === 'add' ? '+ ' : '- '}${op.text}` });
      }
    } else {
      body.addClass('has-both');
      beforeAfter(body, v.before, v.after, null);
    }
  } else if (v.after !== null) {
    const a = body.createDiv({ cls: 'r2p-after' });
    a.createDiv({ cls: 'r2p-ba-label', text: '추가될 내용' });
    a.createDiv({ cls: 'r2p-ba-text', text: v.after });
  }
  if (v.note) card.createDiv({ cls: 'r2p-hint', text: v.note });
  if (v.disabledReason) card.createDiv({ cls: 'r2p-hint r2p-change-disabled', text: v.disabledReason });
  if (s.skipped !== null) card.createDiv({ cls: 'r2p-hint r2p-change-disabled', text: `건너뜀: ${s.skipped}` });
  for (const w of x.warnings) card.createDiv({ cls: 'r2p-hint is-warn r2p-change-warn', text: w });
  if (x.rationale) card.createDiv({ cls: 'r2p-hint', text: x.rationale });
  for (const ev of x.evidence) {
    const ts = ev.timestamp !== null ? `[${formatHms(ev.timestamp)}] ` : '';
    card.createDiv({
      cls: ev.verified ? 'r2p-evidence r2p-evidence-ok' : 'r2p-evidence r2p-evidence-warn',
      text: ev.verified ? `✓ ${ts}"${ev.quote}"` : `⚠ "${ev.quote}" — 전사에서 찾지 못했습니다`,
    });
  }
  if (s.done) card.addClass('is-done');
  box.addEventListener('change', () => card.toggleClass('is-checked', box.checked));
  card.toggleClass('is-checked', box.checked);
  return { card, box };
}
