import { Notice, setIcon } from 'obsidian';
import type { MeetingDetail } from '../../../app/meetingReadModel';
import { isMinutesTranscript } from '../../../vault';
import { sharePercent } from '../../logic/speakers';
import {
  UNKNOWN_SPEAKER,
  buildTranscriptItems,
  highlightRanges,
  nearestItemIndex,
  searchIndex,
  searchItems,
  selectionForGpt,
  selectionText,
  speakerColorMap,
  initialOf,
  type TranscriptItem,
  type UtteranceRow,
} from '../../logic/transcriptRows';
import { writeClipboard } from '../../util';
import { emptyState, iconButton, textButton } from '../dom';
import type { ScreenContext } from '../types';

const FIRST_CHUNK = 150;
const CHUNK = 150;
const SEARCH_DEBOUNCE_MS = 150;

export interface TranscriptTabHooks {
  /** A speaker name/avatar was pressed (named or unnamed label; not the unknown speaker). */
  onSpeaker(evt: MouseEvent, label: string, row?: UtteranceRow): void;
  /** Distinguishing avatar text per speaker name (see avatarLabels); falls back to the plain initial. */
  avatars?: Map<string, string>;
  /** Audio seams: no behaviour yet. */
  onUtteranceActivate?(row: UtteranceRow): void;
  onTimestampActivate?(row: UtteranceRow): void;
  /** 용어 고치기: the utterance (index into the transcript) and the selected text, either may be null. */
  onFixTerm?(row: number | null, selected: string | null): void;
  /** 나누기 제안: find merged question/answer blocks (shown when set). */
  onSuggestSplit?(): void;
}

/** 전사 tab: speaker-coloured utterance list with search, tap-to-rename and multi-select copy. */
export class TranscriptTab {
  private items: TranscriptItem[] = [];
  private hay: string[] = [];
  private rowEls: (HTMLElement | null)[] = [];
  private listEl!: HTMLElement;
  private rootEl!: HTMLElement;
  private selbar!: HTMLElement;
  private selCount!: HTMLElement;
  private selectBtn!: HTMLButtonElement;
  private countEl!: HTMLElement;
  private searchInput!: HTMLInputElement;
  private nextRender = 0;
  private raf: number | null = null;
  private searchTimer: number | null = null;
  private query = '';
  private matches: number[] = [];
  private cur = -1;
  private highlighted = new Set<number>();
  private selecting = false;
  private readonly selected = new Set<number>();
  private lastSel: number | null = null;
  private flashTimer: number | null = null;
  private playing: number | null = null;
  private disposed = false;
  private fixing = false;
  private fixBar: HTMLElement | null = null;
  private selCache: { row: number; text: string; at: number } | null = null;
  private selListening = false;
  private minutes = false;
  private ranging: ((row: UtteranceRow, evt: MouseEvent) => void) | null = null;
  private rangeBar: HTMLElement | null = null;
  private readonly onRangeKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') this.cancelRangePick();
  };

  constructor(
    private readonly ctx: ScreenContext,
    private readonly detail: MeetingDetail,
    private readonly hooks: TranscriptTabHooks,
  ) {}

  // ---------------------------------------------------------------- public API

  getSelection(): number[] {
    return [...this.selected].sort((a, b) => a - b);
  }

  /** True while the user has selected utterances (a reload would lose that). */
  hasSelection(): boolean {
    return this.selected.size > 0 || this.ranging !== null;
  }

  /**
   * Range reassign, step 2: the row at utterance index `startIndex` is the start; the next row tapped is the end
   * (`onPick` gets it with the click event). Escape, 취소 or leaving the tab cancels without calling `onPick`.
   */
  pickRangeEnd(startIndex: number, onPick: (row: UtteranceRow, evt: MouseEvent) => void): void {
    if (!this.listEl) return;
    this.setSelecting(false);
    this.setFixing(false);
    this.cancelRangePick();
    this.ranging = onPick;
    this.rangeBar?.removeClass('r2p-hidden');
    this.rootEl.addClass('is-ranging');
    const k = this.items.findIndex((x) => x.kind === 'utt' && x.row.index === startIndex);
    if (k >= 0) this.rowEls[k]?.addClass('is-range-start');
    document.addEventListener('keydown', this.onRangeKey);
  }

  cancelRangePick(): void {
    if (this.ranging === null) return;
    this.ranging = null;
    this.rangeBar?.addClass('r2p-hidden');
    this.rootEl?.removeClass('is-ranging');
    this.listEl?.querySelectorAll('.r2p-utt.is-range-start').forEach((e) => e.removeClass('is-range-start'));
    document.removeEventListener('keydown', this.onRangeKey);
  }

  getQuery(): string {
    return this.query;
  }

  setQuery(q: string): void {
    if (!this.searchInput) return;
    this.searchInput.value = q;
    this.runSearch(q, false);
  }

  /** Scrolls to the utterance nearest to `sec` and flashes it. */
  scrollToSec(sec: number): void {
    const i = nearestItemIndex(this.items, sec);
    this.renderUpTo(i + 1);
    const el = this.rowEls[i];
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.addClass('is-flash');
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => el.removeClass('is-flash'), 1200);
  }

  /** Playback seam (not called in M2): marks the row playing at `sec`. */
  highlightAt(sec: number): void {
    const i = nearestItemIndex(this.items, sec);
    if (this.playing !== null) this.rowEls[this.playing]?.removeClass('is-playing');
    this.playing = i;
    this.rowEls[i]?.addClass('is-playing');
  }

  // ---------------------------------------------------------------- render

  /** `renderAll` renders every row at once (used when a scroll position must be restored). */
  render(el: HTMLElement, o: { renderAll?: boolean; query?: string } = {}): void {
    this.rootEl = el;
    el.empty();
    const t = this.detail.transcript;
    this.minutes = isMinutesTranscript(t);
    el.toggleClass('is-minutes', this.minutes);
    if (t === null || t.utterances.length === 0) {
      emptyState(el, '전사 노트가 없습니다.', '녹음을 처리하면 전사가 이곳에 표시됩니다.');
      textButton(el, '노트 열기', () => this.ctx.host.actions.openNoteFile(this.detail.doc.path));
      return;
    }
    this.items = buildTranscriptItems(t);
    this.hay = searchIndex(this.items);
    this.rowEls = new Array<HTMLElement | null>(this.items.length).fill(null);

    this.buildToolbar(el);
    if (!this.minutes) this.buildLegend(el);
    this.fixBar = el.createDiv({ cls: 'r2p-fixbar r2p-hidden' });
    this.fixing = false;
    this.fixBar.createSpan({ text: '고칠 단어가 있는 발언을 누르세요.' });
    textButton(this.fixBar, '취소', () => this.setFixing(false));
    this.listEl = el.createDiv({ cls: 'r2p-ulist' });
    this.listEl.addEventListener('click', (e) => this.onListClick(e));
    this.rangeBar = el.createDiv({ cls: 'r2p-fixbar r2p-rangebar r2p-hidden' });
    this.ranging = null;
    this.rangeBar.createSpan({ text: '끝 구간을 누르세요.' });
    textButton(this.rangeBar, '취소', () => this.cancelRangePick());
    this.selbar = el.createDiv({ cls: 'r2p-selbar r2p-hidden' });
    this.buildSelbar();

    this.nextRender = 0;
    this.renderUpTo(o.renderAll ? this.items.length : FIRST_CHUNK);
    if (this.nextRender < this.items.length) this.scheduleRest();
    if (o.query) this.setQuery(o.query);
  }

  private buildToolbar(el: HTMLElement): void {
    const bar = el.createDiv({ cls: 'r2p-ttool' });
    const searchWrap = bar.createDiv({ cls: 'r2p-ttool-search' });
    setIcon(searchWrap.createSpan({ cls: 'r2p-ttool-search-icon' }), 'search');
    this.searchInput = searchWrap.createEl('input', {
      type: 'search',
      cls: 'r2p-search',
      attr: {
        placeholder: this.minutes ? '원문에서 찾기' : '전사에서 찾기',
        enterkeyhint: 'search',
        'aria-label': this.minutes ? '원문에서 찾기' : '전사에서 찾기',
      },
    });
    this.searchInput.addEventListener('input', () => {
      if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.runSearch(this.searchInput.value, true), SEARCH_DEBOUNCE_MS);
    });
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      if (this.searchTimer !== null) {
        window.clearTimeout(this.searchTimer);
        this.searchTimer = null;
        this.runSearch(this.searchInput.value, true);
        return;
      }
      this.step(e.shiftKey ? -1 : 1);
    });
    this.countEl = bar.createSpan({ cls: 'r2p-ttool-count', text: '' });
    iconButton(bar, 'chevron-up', '이전 결과', () => this.step(-1));
    iconButton(bar, 'chevron-down', '다음 결과', () => this.step(1));
    this.selectBtn = textButton(bar, '선택', () => this.setSelecting(!this.selecting), { icon: 'check-square', cls: 'r2p-ttool-btn' });
    this.selectBtn.setAttr('aria-pressed', 'false');
    if (this.hooks.onFixTerm) {
      textButton(bar, '용어 고치기', () => this.startFix(), { icon: 'spell-check', cls: 'r2p-ttool-btn' });
      this.listenSelection();
    }
    if (!this.minutes && this.hooks.onSuggestSplit && this.ctx.host.settings.qaSplitSuggest) {
      textButton(
        bar,
        '나누기 제안',
        () => {
          this.setSelecting(false);
          this.setFixing(false);
          this.cancelRangePick();
          this.hooks.onSuggestSplit?.();
        },
        { icon: 'scissors', cls: 'r2p-ttool-btn' },
      );
    }
    if (!this.minutes) {
      textButton(bar, '화자 이름 지정', () => this.ctx.host.actions.nameSpeakers(this.detail.doc.path), { icon: 'users', cls: 'r2p-ttool-btn' });
    }
  }

  private buildLegend(el: HTMLElement): void {
    const t = this.detail.transcript;
    if (!t) return;
    const colors = speakerColorMap(t);
    const chars = new Map<string, number>();
    let total = 0;
    for (const u of t.utterances) {
      const k = u.speaker && u.speaker.trim() !== '' ? u.speaker : UNKNOWN_SPEAKER;
      chars.set(k, (chars.get(k) ?? 0) + u.text.length);
      total += u.text.length;
    }
    if (colors.size === 0) return;
    const legend = el.createDiv({ cls: 'r2p-legend' });
    for (const [name, color] of colors) {
      const unknown = name === UNKNOWN_SPEAKER;
      const chip = legend.createEl(unknown ? 'span' : 'button', { cls: 'r2p-spk-chip', attr: unknown ? {} : { type: 'button', 'aria-label': `${name} 이름 바꾸기` } });
      chip.createSpan({ cls: `r2p-avatar r2p-c${color}`, text: (!unknown && this.hooks.avatars?.get(name)) || initialOf(unknown ? null : name) });
      chip.createSpan({ cls: 'r2p-spk-chip-name', text: name });
      chip.createSpan({ cls: 'r2p-spk-chip-share', text: `${sharePercent(chars.get(name) ?? 0, total)}%` });
      if (!unknown) chip.addEventListener('click', (e) => this.hooks.onSpeaker(e as MouseEvent, name));
    }
  }

  private buildSelbar(): void {
    this.selCount = this.selbar.createSpan({ cls: 'r2p-selbar-count', text: '0개 선택' });
    const btns = this.selbar.createDiv({ cls: 'r2p-selbar-btns' });
    textButton(btns, '복사', () => void this.copy(false), { cta: true, icon: 'copy' });
    textButton(btns, 'GPT용 복사', () => void this.copy(true), { icon: 'send' });
    textButton(btns, '전체 해제', () => this.clearSelection());
    textButton(btns, '완료', () => this.setSelecting(false));
  }

  private renderUpTo(n: number): void {
    const end = Math.min(n, this.items.length);
    if (this.nextRender >= end) return;
    const frag = document.createDocumentFragment();
    for (let i = this.nextRender; i < end; i++) frag.appendChild(this.renderItem(i));
    this.nextRender = end;
    this.listEl.appendChild(frag);
  }

  private scheduleRest(): void {
    if (this.raf !== null || this.disposed) return;
    this.raf = window.requestAnimationFrame(() => {
      this.raf = null;
      if (this.disposed) return;
      this.renderUpTo(this.nextRender + CHUNK);
      if (this.nextRender < this.items.length) this.scheduleRest();
    });
  }

  private renderItem(i: number): HTMLElement {
    const it = this.items[i];
    if (it.kind === 'gap') {
      const g = createDiv({ cls: 'r2p-gap', text: it.label });
      this.rowEls[i] = g;
      return g;
    }
    const r = it.row;
    const el = createDiv({ cls: ['r2p-utt', `r2p-c${r.colorIndex}`], attr: { 'data-i': String(i) } });
    if (this.selected.has(r.index)) el.addClass('is-sel');
    if (this.playing === i) el.addClass('is-playing');
    el.createSpan({ cls: 'r2p-utt-check', attr: { 'aria-hidden': 'true' } });
    if (this.minutes) {
      const only = el.createDiv({ cls: 'r2p-utt-main' });
      this.fillText(only.createDiv({ cls: 'r2p-utt-text' }), r.text, this.query);
      this.rowEls[i] = el;
      return el;
    }
    const av = el.createDiv({ cls: `r2p-avatar r2p-c${r.colorIndex}`, text: (r.speaker && this.hooks.avatars?.get(r.speaker)) || r.initial, attr: { 'data-act': r.speaker ? 'speaker' : 'none' } });
    if (r.speaker) av.setAttr('role', 'button');
    const main = el.createDiv({ cls: 'r2p-utt-main' });
    const head = main.createDiv({ cls: 'r2p-utt-head' });
    head.createSpan({ cls: r.speaker ? 'r2p-utt-speaker' : 'r2p-utt-speaker is-unknown', text: r.speakerKey, attr: { 'data-act': r.speaker ? 'speaker' : 'none' } });
    head.createSpan({ cls: 'r2p-utt-time', text: r.timeLabel, attr: { 'data-act': 'time' } });
    const text = main.createDiv({ cls: 'r2p-utt-text' });
    this.fillText(text, r.text, this.query);
    this.rowEls[i] = el;
    return el;
  }

  private fillText(el: HTMLElement, text: string, query: string): void {
    const ranges = query === '' ? [] : highlightRanges(text, query);
    if (ranges.length === 0) {
      el.textContent = text;
      return;
    }
    el.textContent = '';
    let at = 0;
    for (const [s, e] of ranges) {
      if (s > at) el.appendChild(document.createTextNode(text.slice(at, s)));
      el.createEl('mark', { text: text.slice(s, e) });
      at = e;
    }
    if (at < text.length) el.appendChild(document.createTextNode(text.slice(at)));
  }

  // ---------------------------------------------------------------- list interaction (one delegated listener)

  private onListClick(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    const rowEl = target?.closest<HTMLElement>('.r2p-utt');
    if (!rowEl) return;
    const i = Number(rowEl.dataset.i);
    const it = this.items[i];
    if (!it || it.kind !== 'utt') return;
    if (this.ranging) {
      const pick = this.ranging;
      this.cancelRangePick();
      pick(it.row, e);
      return;
    }
    if (this.fixing) {
      this.setFixing(false);
      this.hooks.onFixTerm?.(it.row.index, null);
      return;
    }
    if (this.selecting) {
      this.toggleSelect(i, e.shiftKey);
      return;
    }
    const act = target?.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'speaker' && it.row.speaker) {
      this.hooks.onSpeaker(e, it.row.speaker, it.row);
    } else if (act === 'time') {
      this.hooks.onTimestampActivate?.(it.row);
    } else if (window.getSelection()?.isCollapsed ?? true) {
      this.hooks.onUtteranceActivate?.(it.row);
    }
  }

  // ---------------------------------------------------------------- search

  private runSearch(q: string, jump: boolean): void {
    this.searchTimer = null;
    this.query = q.trim() === '' ? '' : q;
    // Highlighting needs every row rendered.
    if (this.query !== '') this.renderUpTo(this.items.length);
    for (const i of this.highlighted) this.refreshRowText(i, '');
    this.highlighted.clear();
    this.rowEls.forEach((el) => el?.removeClass('is-current'));
    this.matches = this.query === '' ? [] : searchItems(this.items, this.query, this.hay);
    for (const i of this.matches) {
      this.refreshRowText(i, this.query);
      this.highlighted.add(i);
    }
    this.cur = this.matches.length > 0 ? 0 : -1;
    this.updateCount();
    if (this.cur >= 0) this.focusMatch(jump);
  }

  private refreshRowText(i: number, query: string): void {
    const it = this.items[i];
    const el = this.rowEls[i]?.querySelector<HTMLElement>('.r2p-utt-text');
    if (it?.kind === 'utt' && el) this.fillText(el, it.row.text, query);
  }

  private step(dir: 1 | -1): void {
    if (this.matches.length === 0) {
      if (this.searchInput.value.trim() !== '') this.runSearch(this.searchInput.value, true);
      return;
    }
    this.cur = (this.cur + dir + this.matches.length) % this.matches.length;
    this.updateCount();
    this.focusMatch(true);
  }

  private focusMatch(scroll: boolean): void {
    this.rowEls.forEach((el) => el?.removeClass('is-current'));
    const el = this.rowEls[this.matches[this.cur]];
    if (!el) return;
    el.addClass('is-current');
    if (scroll) el.scrollIntoView({ block: 'center' });
  }

  private updateCount(): void {
    this.countEl.setText(this.query === '' ? '' : this.matches.length === 0 ? '결과 없음' : `${this.cur + 1}/${this.matches.length}`);
  }

  // ---------------------------------------------------------------- selection and copy

  private setSelecting(on: boolean): void {
    if (on) {
      this.setFixing(false);
      this.cancelRangePick();
    }
    this.selecting = on;
    this.rootEl.toggleClass('is-selecting', on);
    this.selectBtn.toggleClass('is-active', on);
    this.selectBtn.setAttr('aria-pressed', String(on));
    if (!on) this.clearSelection();
    this.updateSelbar();
  }

  /** The text selection is cached because on Android tapping a button clears it before the click handler runs. */
  private listenSelection(): void {
    if (this.selListening) return;
    this.selListening = true;
    this.ctx.component.registerDomEvent(document, 'selectionchange', () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const node = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      const textEl = node?.closest<HTMLElement>('.r2p-utt-text');
      const rowEl = textEl?.closest<HTMLElement>('.r2p-utt');
      if (!textEl || !rowEl) return;
      const it = this.items[Number(rowEl.dataset.i)];
      if (!it || it.kind !== 'utt') return;
      const text = sel.toString().trim();
      const n = Array.from(text).length;
      if (n < 1 || n > 40) return;
      this.selCache = { row: it.row.index, text, at: Date.now() };
    });
  }

  private startFix(): void {
    const c = this.selCache;
    this.selCache = null;
    if (c && Date.now() - c.at <= 10_000) {
      this.hooks.onFixTerm?.(c.row, c.text);
      return;
    }
    this.cancelRangePick();
    this.setFixing(true);
  }

  private setFixing(on: boolean): void {
    if (on && this.selecting) this.setSelecting(false);
    this.fixing = on;
    this.fixBar?.toggleClass('r2p-hidden', !on);
    this.rootEl?.toggleClass('is-fixing', on);
  }

  private toggleSelect(itemIndex: number, range: boolean): void {
    const it = this.items[itemIndex];
    if (it.kind !== 'utt') return;
    if (range && this.lastSel !== null) {
      const [a, b] = [this.lastSel, itemIndex].sort((x, y) => x - y);
      for (let k = a; k <= b; k++) {
        const x = this.items[k];
        if (x.kind === 'utt') this.markSelected(k, x.row.index, true);
      }
    } else {
      this.markSelected(itemIndex, it.row.index, !this.selected.has(it.row.index));
    }
    this.lastSel = itemIndex;
    this.updateSelbar();
  }

  private markSelected(itemIndex: number, uttIndex: number, on: boolean): void {
    if (on) this.selected.add(uttIndex);
    else this.selected.delete(uttIndex);
    this.rowEls[itemIndex]?.toggleClass('is-sel', on);
  }

  private clearSelection(): void {
    this.selected.clear();
    this.lastSel = null;
    this.listEl?.querySelectorAll('.r2p-utt.is-sel').forEach((e) => e.removeClass('is-sel'));
    this.updateSelbar();
  }

  private updateSelbar(): void {
    this.selbar.toggleClass('r2p-hidden', !this.selecting);
    this.selCount.setText(`${this.selected.size}개 선택`);
  }

  private async copy(forGpt: boolean): Promise<void> {
    const t = this.detail.transcript;
    const idx = this.getSelection();
    if (!t || idx.length === 0) {
      new Notice('복사할 발언을 먼저 선택해 주세요.');
      return;
    }
    const text = forGpt ? selectionForGpt(this.detail.doc, t, idx) : selectionText(t, idx);
    const ok = await writeClipboard(text);
    new Notice(ok ? `복사했습니다 (${text.length.toLocaleString()}자).` : '클립보드에 복사하지 못했습니다.');
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRangePick();
    if (this.raf !== null) window.cancelAnimationFrame(this.raf);
    if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.raf = null;
    this.searchTimer = null;
    this.flashTimer = null;
  }
}
