import { Menu, debounce, setIcon } from 'obsidian';
import { UNSORTED_PROJECT } from '../../vault';
import { confirmModal } from '../ConfirmModal';
import { deleteJob, unfinishedDetail, listUnfinishedJobs, type UnfinishedJob } from '../logic/jobs';
import { keysReady } from '../logic/hubActions';
import type { WidthClass } from '../logic/layout';
import {
  dayParts,
  filterRows,
  groupByMonth,
  projectFacets,
  rowMetaLine,
  type MeetingRow,
  type RowFilter,
} from '../logic/meetingRows';
import type { Route } from '../logic/route';
import { adapterJobIO } from '../../platform/jobio';
import { activateOnKey, emptyState, iconButton, pill, section, textButton } from './dom';
import type { Screen, ScreenContext } from './types';

const PAGE = 60;

type HomeRoute = Extract<Route, { screen: 'home' }>;

/** The meeting rows (month groups, paging, empty states). Reused in compact mode by the M2 split layout. */
export class MeetingList {
  private filter: RowFilter;
  private selected: string | null;
  private limit = PAGE;
  private observer: IntersectionObserver | null = null;
  private retry: number | null = null;
  private retries = 0;
  private disposed = false;

  constructor(
    private readonly ctx: ScreenContext,
    private readonly el: HTMLElement,
    private readonly o: { compact: boolean; selectedPath?: string | null; filter: RowFilter },
  ) {
    this.filter = o.filter;
    this.selected = o.selectedPath ?? null;
    if (o.compact) el.addClass('r2p-list-compact');
    this.refresh();
  }

  setFilter(f: RowFilter): void {
    this.filter = f;
    this.limit = PAGE;
    this.refresh();
  }

  setSelected(path: string | null): void {
    this.selected = path;
    for (const r of Array.from(this.el.querySelectorAll<HTMLElement>('.r2p-row'))) {
      r.toggleClass('is-selected', r.dataset.path === path);
    }
  }

  /** Rebuilds the rows; keeps the scroll position. */
  refresh(): void {
    if (this.disposed) return;
    const { index } = this.ctx.host;
    const scroll = this.ctx.scrollEl.scrollTop;
    this.observer?.disconnect();
    this.observer = null;
    if (this.retry !== null) window.clearTimeout(this.retry);
    this.retry = null;
    this.el.empty();

    if (!index.ready()) {
      this.el.createDiv({ cls: 'r2p-empty-hero', text: '불러오는 중…' });
      if (this.retries++ < 20) this.retry = window.setTimeout(() => this.refresh(), 500);
      return;
    }
    const all = index.rows();
    if (all.length === 0) {
      emptyState(this.el, '아직 회의가 없습니다.', '녹음 파일을 올리거나 클로바노트 전사문을 붙여넣으면 회의록을 만들어 드립니다.');
      return;
    }
    const rows = filterRows(all, this.filter, (p) => index.digest(p)?.summaryLine);
    if (rows.length === 0) {
      const e = emptyState(this.el, '검색 결과가 없습니다.');
      const b = textButton(e, '필터 지우기', () => this.ctx.navigate({ screen: 'home', query: '', project: null }, 'push'), {});
      b.addClass('r2p-clear-filter');
      return;
    }
    const shown = rows.slice(0, this.limit);
    index.requestDigests(shown.map((r) => r.path));
    for (const g of groupByMonth(shown)) {
      const month = this.el.createDiv({ cls: 'r2p-month' });
      month.createDiv({ cls: 'r2p-month-title', text: g.label });
      for (const r of g.rows) this.renderRow(month, r);
    }
    if (rows.length > shown.length) {
      const more = this.el.createEl('button', { cls: 'r2p-more', text: `더 보기 (${rows.length - shown.length}개 남음)` });
      const next = (): void => {
        this.limit += PAGE;
        this.refresh();
      };
      more.addEventListener('click', next);
      if (typeof IntersectionObserver !== 'undefined') {
        this.observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) next();
          },
          { root: this.ctx.scrollEl, rootMargin: '400px' },
        );
        this.observer.observe(more);
      }
    }
    this.ctx.scrollEl.scrollTop = scroll;
  }

  private renderRow(parent: HTMLElement, r: MeetingRow): void {
    const { host } = this.ctx;
    const digest = host.index.digest(r.path);
    const row = parent.createDiv({ cls: 'r2p-row', attr: { role: 'button', tabindex: '0', 'data-path': r.path } });
    if (r.path === this.selected) row.addClass('is-selected');

    const d = dayParts(r.date);
    const date = row.createDiv({ cls: 'r2p-row-date' });
    date.createDiv({ cls: 'r2p-row-day', text: d.day });
    date.createDiv({ cls: 'r2p-row-wd', text: d.weekday });

    const main = row.createDiv({ cls: 'r2p-row-main' });
    main.createDiv({ cls: 'r2p-row-title', text: r.title });
    const meta = rowMetaLine(r);
    if (meta !== '') main.createDiv({ cls: 'r2p-row-meta', text: meta });
    if (digest === undefined) main.createDiv({ cls: 'r2p-row-summary is-loading' });
    else if (digest.summaryLine) main.createDiv({ cls: 'r2p-row-summary', text: digest.summaryLine });

    const badges = row.createDiv({ cls: 'r2p-row-badges' });
    if (r.project === null || r.project === UNSORTED_PROJECT) pill(badges, '미분류', 'muted');
    else pill(badges, r.project, 'accent');
    if (r.reviewed) pill(badges, '검토 완료');
    if (!r.hasTranscript) pill(badges, '전사 없음', 'muted');
    if (digest?.canonical === 'placeholder') pill(badges, '요약 실패', 'error');
    if (digest && digest.openActions > 0) pill(badges, `할 일 ${digest.openActions}`, 'warn');

    const open = (): void => this.ctx.navigate({ screen: 'meeting', path: r.path, tab: 'summary' }, 'push');
    row.addEventListener('click', open);
    activateOnKey(row, open);
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const a = host.actions;
      const m = new Menu();
      m.addItem((i) => i.setTitle('노트 열기').setIcon('file-text').onClick(() => a.openNoteFile(r.path)));
      m.addItem((i) => i.setTitle('GPT에 보내기').setIcon('send').onClick(() => a.gptSend(r.path)));
      m.addItem((i) => i.setTitle('화자 이름 지정').setIcon('users').onClick(() => a.nameSpeakers(r.path)));
      m.showAtMouseEvent(e);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.observer?.disconnect();
    this.observer = null;
    if (this.retry !== null) window.clearTimeout(this.retry);
    this.retry = null;
  }
}

export class HomeScreen implements Screen {
  private list: MeetingList | null = null;
  private unsubscribe: (() => void) | null = null;
  private facetEls: HTMLElement[] = [];
  private jobsEl: HTMLElement | null = null;
  private disposed = false;

  constructor(
    private readonly ctx: ScreenContext,
    private route: HomeRoute,
  ) {}

  async render(): Promise<void> {
    const { ctx } = this;
    const { host } = ctx;
    const root = ctx.root;

    // Header: title, more menu, search (+ chips on medium/narrow).
    const header = root.createDiv({ cls: 'r2p-header' });
    const top = header.createDiv({ cls: 'r2p-topbar' });
    top.createSpan({ cls: 'r2p-topbar-title', text: '회의' });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    iconButton(actions, 'more-vertical', '더 보기', (e) => this.showMore(e));
    const tools = header.createDiv({ cls: 'r2p-home-tools' });
    const search = tools.createEl('input', {
      type: 'search',
      cls: 'r2p-search',
      attr: { placeholder: '제목, 참석자, 프로젝트, 요약으로 검색', enterkeyhint: 'search', 'aria-label': '회의 검색' },
    });
    search.value = this.route.query;
    const chips = tools.createDiv({ cls: 'r2p-filter-chips' });
    this.facetEls.push(chips);

    const apply = debounce(
      () => {
        this.route = { ...this.route, query: search.value };
        ctx.navigate(this.route, 'replace');
        this.list?.setFilter(this.currentFilter());
      },
      200,
      true,
    );
    search.addEventListener('input', () => apply());
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) search.blur();
    });

    const body = root.createDiv({ cls: 'r2p-body r2p-home' });
    const k = keysReady(host.settings);
    if (!k.transcribe || !k.llm) {
      const banner = body.createDiv({ cls: 'r2p-banner' });
      banner.createSpan({ text: '먼저 API 키를 설정하세요. 설정에서 서버 주소와 API 키를 입력하면 바로 쓸 수 있습니다.' });
      textButton(banner, '설정 열기', () => host.actions.openSettings());
    }
    const layout = body.createDiv({ cls: 'r2p-home-layout' });
    const side = layout.createEl('aside', { cls: 'r2p-side' });
    this.hero(side);
    const facets = side.createDiv({ cls: 'r2p-facets' });
    this.facetEls.push(facets);
    const main = layout.createEl('main', { cls: 'r2p-home-main' });
    this.hero(main);
    this.jobsEl = main.createDiv({ cls: 'r2p-jobs' });
    const listEl = main.createDiv({ cls: 'r2p-list' });

    this.list = new MeetingList(ctx, listEl, { compact: false, filter: this.currentFilter() });
    this.renderFacets();
    this.unsubscribe = host.index.subscribe(() => {
      if (this.disposed) return;
      this.list?.refresh();
      this.renderFacets();
    });
    void this.loadJobs();
  }

  private currentFilter(): RowFilter {
    return { query: this.route.query, project: this.route.project };
  }

  private hero(parent: HTMLElement): void {
    const { actions } = this.ctx.host;
    const hero = parent.createDiv({ cls: 'r2p-hero' });
    const done = (p: string): void => this.ctx.navigate({ screen: 'meeting', path: p, tab: 'summary' }, 'push');
    textButton(hero, '새 녹음 올리기', () => actions.processRecording({ onDone: done }), { cta: true, icon: 'upload', cls: 'r2p-bigbtn' });
    textButton(hero, '전사문 붙여넣기', () => actions.pasteTranscript({ onDone: done }), { icon: 'clipboard-paste', cls: 'r2p-bigbtn' });
  }

  private renderFacets(): void {
    const facets = projectFacets(this.ctx.host.index.rows());
    // A selected project that no longer exists falls back to the full list without changing the route.
    for (const el of this.facetEls) {
      const chip = el.hasClass('r2p-filter-chips');
      el.empty();
      if (this.ctx.host.index.rows().length === 0) continue;
      for (const f of facets) {
        const b = el.createEl('button', {
          cls: chip ? 'r2p-filter-chip' : 'r2p-facet',
          attr: { type: 'button' },
        });
        if (f.key === this.route.project) b.addClass('is-selected');
        b.createSpan({ cls: 'r2p-facet-label', text: f.label });
        b.createSpan({ cls: 'r2p-facet-count', text: String(f.count) });
        b.addEventListener('click', () => {
          this.route = { ...this.route, project: f.key };
          this.ctx.navigate(this.route, 'replace');
          this.list?.setFilter(this.currentFilter());
          this.renderFacets();
        });
      }
    }
  }

  private showMore(e: MouseEvent): void {
    const { host } = this.ctx;
    const m = new Menu();
    m.addItem((i) => i.setTitle('R2P 메뉴 열기').setIcon('mic').onClick(() => host.actions.openHub()));
    m.addItem((i) => i.setTitle('설정').setIcon('settings').onClick(() => host.actions.openSettings()));
    m.addItem((i) => i.setTitle('볼트 폴더 만들기').setIcon('folder-plus').onClick(() => void host.actions.setup()));
    m.addItem((i) => i.setTitle('새로고침').setIcon('refresh-cw').onClick(() => host.index.invalidateAll()));
    m.showAtMouseEvent(e);
  }

  private async loadJobs(): Promise<void> {
    const { host } = this.ctx;
    const el = this.jobsEl;
    if (!el) return;
    let jobs: UnfinishedJob[] = [];
    try {
      const all = await listUnfinishedJobs(adapterJobIO(host.app.vault.adapter), host.pluginDir);
      const store = host.buildDeps().jobs;
      for (const j of all) {
        if ((await store.isProcessed(j.fingerprint).catch(() => null)) === null) jobs.push(j);
      }
    } catch {
      jobs = [];
    }
    if (this.disposed) return;
    this.renderJobs(el, jobs);
  }

  private renderJobs(el: HTMLElement, jobs: UnfinishedJob[]): void {
    const { host } = this.ctx;
    el.empty();
    if (jobs.length === 0) return;
    const body = section(el, '끝나지 않은 처리');
    for (const j of jobs.slice(0, 3)) {
      const card = body.createDiv({ cls: 'r2p-jobcard' });
      setIcon(card.createDiv({ cls: 'r2p-jobcard-icon' }), 'rotate-ccw');
      const text = card.createDiv({ cls: 'r2p-jobcard-text' });
      text.createDiv({ cls: 'r2p-jobcard-title', text: j.fileName });
      text.createDiv({ cls: 'r2p-jobcard-desc', text: unfinishedDetail(j, Date.now()) });
      const bar = card.createDiv({ cls: 'r2p-jobcard-actions' });
      textButton(bar, '이어서 처리', () => host.actions.resumeJob(j), { cta: true });
      textButton(bar, '기록 삭제', () => {
        void confirmModal(host.app, {
          title: '작업 기록 삭제',
          body: '끝난 구간 기록을 지웁니다. 같은 녹음을 다시 처리하면 처음부터 전사합니다.',
          ok: '삭제',
          cancel: '취소',
          danger: true,
        }).then(async (ok) => {
          if (!ok) return;
          await deleteJob(adapterJobIO(host.app.vault.adapter), host.pluginDir, j.fingerprint);
          if (!this.disposed) this.renderJobs(el, jobs.filter((x) => x.fingerprint !== j.fingerprint));
        });
      });
    }
    if (jobs.length > 3) body.createDiv({ cls: 'r2p-hint', text: `외 ${jobs.length - 3}건` });
  }

  onWidthChanged(_w: WidthClass): void {
    // Layout switches are pure CSS (chips vs side list); nothing to reload.
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.list?.dispose();
    this.list = null;
  }
}
