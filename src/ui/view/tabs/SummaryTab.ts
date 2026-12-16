import { MarkdownRenderer, Notice } from 'obsidian';
import { checkSummaryRedo } from '../../../app';
import { setActionDone } from '../../../app/meetingEdits';
import type { MeetingActionView, MeetingDetail } from '../../../app/meetingReadModel';
import { localDate } from '../../../vault';
import { confirmModal } from '../../ConfirmModal';
import type { RedoState } from '../../logic/summaryRedo';
import { REDO_PROGRESS } from '../../SummaryRedoScheduler';
import { actionDoneNotice, actionMeta, summaryBlocks, type SummaryBlock, type SummaryLine } from '../../logic/summaryView';
import { formatClock } from '../../logic/transcriptRows';
import { noticeError, renderError } from '../../util';
import { emptyState, pill, textButton } from '../dom';
import type { ScreenContext } from '../types';

const STALE_SPEAKERS_TEXT = '화자를 바꾼 뒤 요약을 다시 만들지 않았습니다.';

export interface SummaryTabHooks {
  /** A timestamp chip was pressed; null when there is no transcript to jump to. */
  gotoTimestamp: ((sec: number) => void) | null;
  /** The view is about to write (suppress the file-change reload). */
  onWrite: () => void;
  /** "요약 다시 만들기" from the out-of-date banner; null when it cannot be offered (no transcript, move unfinished). */
  onResummarize: (() => void) | null;
  /** The automatic re-summary after speaker names: its state and the banner buttons. */
  redo: {
    state: RedoState;
    /** A manual re-summary of this meeting is running. */
    manualRunning: boolean;
    runNow(): void;
    decline(): void;
    cancel(): void;
  };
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
    this.renderBanner(el);
    this.renderMinutesBar(el);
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

  /** Imported minutes: a pill (and, for a verbatim import, the button that structures it). */
  private renderMinutesBar(el: HTMLElement): void {
    const doc = this.detail.doc;
    if (doc.frontmatter.sourceKind !== 'minutes') return;
    const o = doc.canonical?.origin;
    const verbatim = !!o && o.kind === 'pipeline' && o.mode === 'verbatim';
    const bar = el.createDiv({ cls: 'r2p-minutes-bar' });
    pill(bar, '가져온 회의록', 'muted');
    if (verbatim) pill(bar, '원문 그대로', 'muted');
    const manual = this.hooks.onResummarize;
    if (verbatim && manual && !this.hooks.redo.manualRunning) {
      textButton(
        bar,
        '구조화하기',
        () => {
          if (doc.frontmatter.status !== 'reviewed') {
            manual();
            return;
          }
          void confirmModal(this.ctx.host.app, {
            title: '구조화하기',
            body: '이 회의는 ‘검토 완료’로 표시돼 있습니다. 원문을 정리해 요약으로 바꿀까요? 지금 내용은 정리 이력에 남습니다.',
            ok: '구조화하기',
            cancel: '취소',
          }).then((ok) => (ok ? manual() : undefined));
        },
        { icon: 'wand-2', cta: true },
      );
    }
  }

  /** One banner at most: running, scheduled, "all named but not re-made", names missing, or out of date. */
  private renderBanner(el: HTMLElement): void {
    const { detail, ctx } = this;
    const fm = detail.doc.frontmatter;
    const redo = this.hooks.redo;
    const settingOn = ctx.host.settings.autoResummarizeAfterSpeakers !== false;
    const check = detail.transcript ? checkSummaryRedo(detail.doc, detail.transcript, settingOn) : null;
    const manual = this.hooks.onResummarize;
    const make = (cls: string, text: string): HTMLElement => {
      const banner = el.createDiv({ cls: `r2p-banner ${cls}`, attr: { role: 'status' } });
      banner.createSpan({ text });
      return banner;
    };

    const st = redo.state;
    if (st.kind === 'running' || redo.manualRunning) {
      const banner = make('r2p-summary-redo', REDO_PROGRESS);
      if (st.kind === 'running' && st.abortable) textButton(banner, '취소', redo.cancel);
      return;
    }
    if (st.kind === 'scheduled') {
      const banner = make('r2p-summary-redo', '');
      const label = banner.querySelector('span');
      const paint = (): void => {
        const left = Math.ceil((st.dueAt - Date.now()) / 1000);
        label?.setText(left > 0 ? `화자 지정이 끝나면 요약을 다시 만듭니다 (${left}초 후).` : '요약을 다시 만들 준비를 하고 있습니다…');
      };
      paint();
      ctx.component.registerInterval(window.setInterval(() => (banner.isConnected ? paint() : undefined), 1000));
      textButton(banner, '지금 만들기', redo.runNow, { icon: 'refresh-cw' });
      textButton(banner, '이번엔 안 함', redo.decline);
      return;
    }
    const namedAll = fm.summarySpeakers === 'generic' && check !== null && check.missing.length === 0 && check.block !== 'moving';
    if (namedAll && manual) {
      if (check.block === 'edited') {
        const banner = make('r2p-summary-redo', '화자를 모두 지정했습니다. 직접 고친 요약이라 자동으로 다시 만들지 않았습니다.');
        textButton(
          banner,
          '요약 다시 만들기',
          () =>
            void confirmModal(ctx.host.app, {
              title: '요약 다시 만들기',
              body: '직접 고친 내용이 있는 요약입니다. 새로 만들면 지금 요약은 정리 이력으로 옮겨지고 새 요약으로 바뀝니다.',
              ok: '다시 만들기',
              cancel: '취소',
            }).then((ok) => (ok ? manual() : undefined)),
          { icon: 'refresh-cw' },
        );
      } else {
        const banner = make('r2p-summary-redo', '화자를 모두 지정했습니다. 요약은 아직 이전 화자 기준입니다.');
        textButton(banner, '요약 다시 만들기', manual, { icon: 'refresh-cw' });
      }
      return;
    }
    if (fm.summarySpeakers === 'generic' && check !== null && check.block === 'names-missing' && settingOn) {
      el.createDiv({
        cls: 'r2p-hint r2p-summary-names',
        text: `이름 없는 화자 ${check.missing.length}명(${check.missing.join(', ')}) · 모두 지정하면 요약을 다시 만듭니다.`,
      });
    }
    if (fm.summaryStale === 'speakers') {
      const banner = make('r2p-summary-stale', STALE_SPEAKERS_TEXT);
      if (manual) textButton(banner, '요약 다시 만들기', manual, { icon: 'refresh-cw' });
    }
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
