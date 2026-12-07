import { MarkdownRenderer, Notice } from 'obsidian';
import { setActionDone } from '../../../app/meetingEdits';
import type { MeetingActionView, MeetingDetail } from '../../../app/meetingReadModel';
import { localDate } from '../../../vault';
import { actionDoneNotice, actionMeta, summaryBlocks, type SummaryBlock, type SummaryLine } from '../../logic/summaryView';
import { formatClock } from '../../logic/transcriptRows';
import { noticeError, renderError } from '../../util';
import { emptyState, textButton } from '../dom';
import type { ScreenContext } from '../types';

const STALE_SPEAKERS_TEXT = '화자를 바꾼 뒤 요약을 다시 만들지 않았습니다.';

export interface SummaryTabHooks {
  /** A timestamp chip was pressed; null when there is no transcript to jump to. */
  gotoTimestamp: ((sec: number) => void) | null;
  /** The view is about to write (suppress the file-change reload). */
  onWrite: () => void;
  /** "요약 다시 만들기" from the out-of-date banner; null when it cannot be offered (no transcript, move unfinished). */
  onResummarize: (() => void) | null;
}

/** 요약 tab: cards for key points, decisions, action items, open questions and the rest of the structured summary. */
export class SummaryTab {
  constructor(
    private readonly ctx: ScreenContext,
    private readonly detail: MeetingDetail,
    private readonly hooks: SummaryTabHooks,
  ) {}

  async render(el: HTMLElement): Promise<void> {
    const { detail, ctx } = this;
    el.empty();
    if (detail.doc.frontmatter.summaryStale === 'speakers') {
      const banner = el.createDiv({ cls: 'r2p-banner r2p-summary-stale', attr: { role: 'status' } });
      banner.createSpan({ text: STALE_SPEAKERS_TEXT });
      const redo = this.hooks.onResummarize;
      if (redo) textButton(banner, '요약 다시 만들기', redo, { icon: 'refresh-cw' });
    }
    const c = detail.doc.canonical;
    if (c === null) {
      emptyState(el, '정리본이 없습니다.', '노트를 열어 상태를 확인해 주세요.');
      textButton(el, '노트 열기', () => ctx.host.actions.openNoteFile(detail.doc.path));
      return;
    }
    if (c.origin.kind === 'placeholder') {
      renderError(el, {
        message: `요약을 만들지 못했습니다 (${c.origin.reason}).`,
        next: '전사는 저장되어 있습니다. 노트를 열어 안내를 확인해 주세요.',
        action: 'none',
        detail: '',
      });
      const bar = el.createDiv({ cls: 'r2p-errorbox-actions' });
      textButton(bar, '노트 열기', () => ctx.host.actions.openNoteFile(detail.doc.path));
      return;
    }
    if (detail.summary === null) {
      const card = el.createDiv({ cls: 'r2p-card' });
      const md = card.createDiv({ cls: 'r2p-md markdown-rendered' });
      await MarkdownRenderer.render(ctx.host.app, c.markdown, md, detail.doc.path, ctx.component);
      return;
    }
    const today = localDate(new Date());
    const blocks = summaryBlocks(detail.summary, detail.actions);
    const grid = el.createDiv({ cls: 'r2p-sum-grid' });
    const main = grid.createDiv({ cls: 'r2p-sum-main' });
    const side = grid.createDiv({ cls: 'r2p-sum-side' });
    blocks.forEach((b, i) => {
      const wide = b.id === 'summary' || b.id === 'topics' || b.id === 'corrections';
      const card = (wide ? main : side).createDiv({ cls: ['r2p-card', `r2p-card-${b.id}`] });
      card.style.order = String(i);
      this.renderBlock(card, b, today);
    });
  }

  private renderBlock(card: HTMLElement, b: SummaryBlock, today: string): void {
    const count = b.kind === 'lines' ? b.items.length : b.kind === 'actions' ? b.items.length : b.topics.length;
    const head = card.createEl('h3', { cls: 'r2p-card-title' });
    head.createSpan({ text: b.title });
    if (count > 0 && b.id !== 'summary') head.createSpan({ cls: 'r2p-count', text: String(count) });
    if (b.kind === 'lines') {
      if (b.items.length === 0) {
        card.createDiv({ cls: 'r2p-empty-line', text: b.emptyText ?? '' });
        return;
      }
      const ul = card.createEl('ul', { cls: b.id === 'summary' ? 'r2p-lines is-points' : 'r2p-lines' });
      for (const l of b.items) this.renderLine(ul.createEl('li'), l);
    } else if (b.kind === 'actions') {
      this.renderActions(card, b.items, b.emptyText, today);
    } else {
      const narrow = this.ctx.width() === 'r2p-w-narrow';
      for (const t of b.topics) {
        const d = card.createEl('details', { cls: 'r2p-topic' });
        if (!narrow) d.setAttr('open', '');
        const s = d.createEl('summary');
        s.createSpan({ cls: 'r2p-topic-title', text: t.title });
        this.chips(s, t.timestamps);
        const ul = d.createEl('ul', { cls: 'r2p-lines' });
        for (const p of t.points) this.renderLine(ul.createEl('li'), p);
      }
    }
  }

  private renderLine(li: HTMLElement, l: SummaryLine): void {
    li.createSpan({ cls: 'r2p-line-text', text: l.text });
    if (l.speaker) li.createSpan({ cls: 'r2p-line-by', text: ` — ${l.speaker}` });
    this.chips(li, l.timestamps);
  }

  private chips(parent: HTMLElement, secs: number[]): void {
    for (const sec of secs) {
      const label = formatClock(sec);
      const goto = this.hooks.gotoTimestamp;
      if (!goto) {
        parent.createSpan({ cls: 'r2p-ts is-static', text: label });
        continue;
      }
      const b = parent.createEl('button', { cls: 'r2p-ts', text: label, attr: { type: 'button', 'aria-label': `전사 ${label}로 이동` } });
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        goto(sec);
      });
    }
  }

  private renderActions(card: HTMLElement, items: MeetingActionView[], emptyText: string, today: string): void {
    if (items.length === 0) {
      card.createDiv({ cls: 'r2p-empty-line', text: emptyText });
      return;
    }
    const list = card.createDiv({ cls: 'r2p-actions' });
    for (const a of items) {
      const meta = actionMeta(a, today);
      const row = list.createEl('label', { cls: a.done ? 'r2p-action is-done' : 'r2p-action' });
      const box = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': a.item.task } });
      box.checked = a.done;
      if (a.done) {
        box.disabled = true;
        row.title = '완료 취소는 노트에서 직접 고쳐 주세요';
      }
      const body = row.createDiv({ cls: 'r2p-action-body' });
      body.createDiv({ cls: 'r2p-action-task', text: a.item.task });
      const pills = body.createDiv({ cls: 'r2p-action-meta' });
      if (meta.owner) pills.createSpan({ cls: 'r2p-pill', text: meta.owner });
      if (meta.due) pills.createSpan({ cls: meta.overdue ? 'r2p-pill is-error' : 'r2p-pill', text: `${meta.due}${meta.overdue ? ' 지남' : ''}` });
      if (a.done && a.doneDate) pills.createSpan({ cls: 'r2p-pill is-muted', text: `${a.doneDate} 완료` });
      if (a.item.sourceNote) pills.createSpan({ cls: 'r2p-pill is-muted', text: `출처 ${a.item.sourceNote}` });
      this.chips(pills, a.item.timestamps);
      box.addEventListener('change', () => {
        if (!box.checked || box.disabled) return;
        void this.tick(a, row, box);
      });
    }
    if (items.some((a) => a.done)) {
      card.createDiv({ cls: 'r2p-hint r2p-action-hint', text: '완료한 항목은 여기서 되돌릴 수 없습니다. 되돌리려면 노트에서 직접 고쳐 주세요.' });
    }
  }

  private async tick(a: MeetingActionView, row: HTMLElement, box: HTMLInputElement): Promise<void> {
    box.disabled = true;
    row.addClass('is-saving');
    this.hooks.onWrite();
    try {
      const r = await setActionDone(this.ctx.host.buildDeps(), {
        actionId: a.item.id,
        meetingPath: this.detail.doc.path,
        project: null,
      });
      row.removeClass('is-saving');
      if (!r.meetingUpdated && !r.projectUpdated) {
        // Nothing changed: keep the box checked only if the note already says done.
        const note = r.warnings.length > 0 ? r.warnings.join(' ') : '변경된 내용이 없습니다.';
        new Notice(note, 8000);
        box.checked = a.done;
        box.disabled = a.done;
        return;
      }
      a.done = true;
      a.item.done = true;
      a.doneDate = localDate(new Date());
      row.addClass('is-done');
      row.title = '완료 취소는 노트에서 직접 고쳐 주세요';
      new Notice(actionDoneNotice(a.item.task, r), r.warnings.length > 0 ? 10000 : 5000);
      for (const w of r.warnings) new Notice(w, 10000);
    } catch (e) {
      row.removeClass('is-saving');
      box.checked = false;
      box.disabled = false;
      noticeError('완료로 표시하지 못했습니다', e);
    }
  }
}
