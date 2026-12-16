import { Menu, Notice } from 'obsidian';
import { loadMeetingDetail, type MeetingDetail } from '../../app/meetingReadModel';
import { NoteNotFoundError, UNSORTED_PROJECT, normalizeForCompare } from '../../vault';
import type { WidthClass } from '../logic/layout';
import { formatMeetingDate, formatMinutes } from '../logic/meetingRows';
import { redoLabel } from '../logic/minutesForm';
import { TAB_LABELS, tabStates, type MeetingTab, type Route } from '../logic/route';
import { avatarLabels } from '../logic/avatar';
import { UNKNOWN_SPEAKER, speakerColorMap, type UtteranceRow } from '../logic/transcriptRows';
import { noticeError, offerUndo, renderError } from '../util';
import { changeMeetingKind, ensureKindsNote } from '../../app/meetingKind';
import { KIND_UNSET, kindByName } from '../../kinds/model';
import { emptyState, iconButton, pill, textButton } from './dom';
import { MeetingList } from './HomeScreen';
import { openAssignProject } from './AssignProjectModal';
import { openSpeakerMenu } from './SpeakerMenu';
import { runSplitSuggestions } from './qaSplitFlow';
import { openFixTerm } from './FixTermModal';
import { openClovaSpeakers } from './ClovaSpeakersModal';
import { CLOVA_FLOW_MSG, CLOVA_RUNNING_MSG } from '../logic/clovaSpeakers';
import { RunBar } from './RunPanel';
import { guardWriting, promptDeleteMeeting, promptRenameMeeting, runResummarize } from './meetingOps';
import { moveMeetingToProject } from '../../app/assignProject';
import { openAssistant } from './AssistantModal';
import { AskTab } from './tabs/AskTab';
import { GptTab } from './tabs/GptTab';
import { SummaryTab } from './tabs/SummaryTab';
import { TranscriptTab } from './tabs/TranscriptTab';
import type { Screen, ScreenContext } from './types';

type MeetingRoute = Extract<Route, { screen: 'meeting' }>;

/** Meeting detail: header, meta block, sticky tab bar, 요약 / 전사 / GPT / 질문 tabs, refresh guard and (on wide containers) the list on the left. */
export class MeetingScreen implements Screen {
  /** Scroll position of the left list survives navigating between meetings (the screen is rebuilt per route). */
  private static listScroll = 0;

  private detail: MeetingDetail | null = null;
  private disposed = false;
  private seq = 0;
  private suppressUntil = 0;
  private editing = 0;

  private split = false;
  private paneEl: HTMLElement | null = null;
  private headerEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private tabsEl: HTMLElement | null = null; // created in showDetail, below the meta block
  private bodyEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private panes = new Map<MeetingTab, HTMLElement>();
  private mounted = new Set<MeetingTab>();
  private readonly scrollPos = new Map<MeetingTab, number>();
  private summary: SummaryTab | null = null;
  private transcript: TranscriptTab | null = null;
  private gpt: GptTab | null = null;
  private ask: AskTab | null = null;
  private flowUnsub: (() => void) | null = null;
  private avatars: Map<string, string> = new Map();
  private tabsObserver: ResizeObserver | null = null;
  private list: MeetingList | null = null;
  private listEl: HTMLElement | null = null;
  private unsubscribe: (() => void) | null = null;
  private redoUnsub: (() => void) | null = null;
  private redoSig = '';
  private runBar: RunBar | null = null;
  private headObserver: ResizeObserver | null = null;
  private titleObserver: IntersectionObserver | null = null;

  constructor(
    private readonly ctx: ScreenContext,
    private route: MeetingRoute,
  ) {}

  // ---------------------------------------------------------------- frame

  async render(): Promise<void> {
    this.buildFrame();
    await this.load(false);
  }

  private scroller(): HTMLElement {
    return this.split && this.paneEl ? this.paneEl : this.ctx.scrollEl;
  }

  private buildFrame(): void {
    const { ctx } = this;
    this.teardownFrame();
    const root = ctx.root;
    root.empty();
    this.split = ctx.width() === 'r2p-w-wide';
    root.toggleClass('r2p-has-split', this.split);
    let host: HTMLElement = root;
    if (this.split) {
      const wrap = root.createDiv({ cls: 'r2p-split' });
      const left = wrap.createEl('aside', { cls: 'r2p-split-list' });
      this.listEl = left;
      host = wrap.createDiv({ cls: 'r2p-split-pane' });
      const listCtx: ScreenContext = { ...ctx, scrollEl: left };
      this.list = new MeetingList(listCtx, left, { compact: true, selectedPath: this.route.path, filter: { query: '', project: null } });
      left.scrollTop = MeetingScreen.listScroll;
      this.unsubscribe = ctx.host.index.subscribe(() => {
        if (!this.disposed) this.list?.refresh();
      });
      window.requestAnimationFrame(() => {
        if (this.disposed) return;
        left.scrollTop = MeetingScreen.listScroll;
        if (MeetingScreen.listScroll === 0) left.querySelector('.r2p-row.is-selected')?.scrollIntoView({ block: 'nearest' });
      });
    }
    this.paneEl = host;
    const header = host.createDiv({ cls: 'r2p-header r2p-mhead' });
    this.headerEl = header;
    const top = header.createDiv({ cls: 'r2p-topbar' });
    iconButton(top, 'arrow-left', '목록으로', () => ctx.up());
    this.titleEl = top.createSpan({ cls: 'r2p-topbar-title' });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    textButton(actions, '노트 열기', () => ctx.host.actions.openNoteFile(this.route.path), { icon: 'file-text', cls: 'r2p-open-note' });
    iconButton(actions, 'wand-2', '말로 고치기', () => this.openAssistant());
    iconButton(actions, 'more-vertical', '더 보기', (e) => this.showMore(e));
    this.runBar = new RunBar(header.createDiv({ cls: 'r2p-runbar-wrap' }), ctx.host, {
      openMeeting: (path, tab) => ctx.navigate({ screen: 'meeting', path, tab }, 'push'),
      openHome: () => ctx.up(),
    });
    this.tabsEl = null;
    this.bodyEl = host.createDiv({ cls: 'r2p-body r2p-detail' });
    this.bannerEl = null;
    this.redoUnsub = ctx.host.redo.subscribe(() => {
      // re-render only when the state of THIS meeting changed
      if (this.disposed || this.redoSignature() === this.redoSig) return;
      this.redoSig = this.redoSignature();
      void this.load(true);
    });

    this.headObserver = new ResizeObserver(() => this.updateHeadVars());
    this.headObserver.observe(header);
  }

  /** --r2p-top-h: the sticky top bar; --r2p-mhead-h: top bar + sticky tab bar (what sticky toolbars of the tabs sit below). */
  private updateHeadVars(): void {
    const host = this.paneEl;
    const header = this.headerEl;
    if (!host || !header) return;
    const top = header.offsetHeight;
    host.style.setProperty('--r2p-top-h', `${top}px`);
    host.style.setProperty('--r2p-mhead-h', `${top + (this.tabsEl?.offsetHeight ?? 0)}px`);
  }

  private teardownFrame(): void {
    this.tabsObserver?.disconnect();
    this.tabsObserver = null;
    this.flowUnsub?.();
    this.flowUnsub = null;
    if (this.split && this.listEl) MeetingScreen.listScroll = this.listEl.scrollTop;
    this.headObserver?.disconnect();
    this.headObserver = null;
    this.titleObserver?.disconnect();
    this.titleObserver = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.redoUnsub?.();
    this.redoUnsub = null;
    this.list?.dispose();
    this.list = null;
    this.listEl = null;
    this.runBar?.dispose();
    this.runBar = null;
    this.disposeTabs();
  }

  private disposeTabs(): void {
    this.transcript?.dispose();
    this.transcript = null;
    this.gpt?.dispose();
    this.gpt = null;
    this.ask?.dispose();
    this.ask = null;
    this.summary = null;
    this.mounted.clear();
    this.panes.clear();
  }

  private showMore(e: MouseEvent): void {
    const d = this.detail;
    const m = new Menu();
    if (d) m.addItem((i) => i.setTitle('제목 바꾸기').setIcon('pencil').onClick(() => this.renameTitle()));
    if (d?.doc.transcriptPath) {
      const p = d.doc.transcriptPath;
      m.addItem((i) => i.setTitle('전사 노트 열기').setIcon('file-text').onClick(() => this.ctx.host.actions.openNoteFile(p)));
    }
    if (d && d.doc.frontmatter.project && d.doc.frontmatter.project !== UNSORTED_PROJECT && !d.doc.frontmatter.movingFrom) {
      m.addItem((i) => i.setTitle('프로젝트 바꾸기').setIcon('folder-input').onClick(() => this.openMove()));
    }
    if (d) m.addItem((i) => i.setTitle('말로 고치기').setIcon('wand-2').onClick(() => this.openAssistant()));
    if (d) m.addItem((i) => i.setTitle('용어 고치기').setIcon('spell-check').onClick(() => this.openFix(null, null)));
    const minutes = d?.doc.frontmatter.sourceKind === 'minutes';
    if (d?.transcript && !d.doc.frontmatter.movingFrom && !minutes) m.addItem((i) => i.setTitle('클로바 화자 가져오기').setIcon('users').onClick(() => this.openClovaSpeakers()));
    if (d?.transcript && !d.doc.frontmatter.movingFrom) m.addItem((i) => i.setTitle(d ? redoLabel(d.doc) : '요약 다시 만들기').setIcon('rotate-cw').onClick(() => this.resummarize()));
    m.addItem((i) => i.setTitle('새로고침').setIcon('refresh-cw').onClick(() => void this.load(true)));
    if (d) {
      m.addSeparator();
      m.addItem((i) =>
        i
          .setTitle('회의 삭제')
          .setIcon('trash-2')
          .onClick(() => void promptDeleteMeeting(this.ctx.host, this.route.path, () => this.ctx.up())),
      );
    }
    m.showAtMouseEvent(e);
  }

  private openAssistant(): void {
    const p = this.route.path;
    openAssistant(this.ctx.host, {
      meetingPath: p,
      onChanged: (np) => {
        this.noteWrite();
        if (np && np !== p) this.ctx.navigate({ screen: 'meeting', path: np, tab: this.route.tab }, 'replace');
        else void this.load(true);
      },
    });
  }

  private openMove(): void {
    const fm = this.detail?.doc.frontmatter;
    if (!fm) return;
    openAssignProject(this.ctx.host, {
      meetingPath: this.route.path,
      meetingTitle: fm.title,
      current: fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : null,
      suggestion: fm.suggestedProject ?? null,
      onDone: () => {
        this.noteWrite();
        void this.load(true);
      },
    });
  }

  /** Menu at the button: the kinds in priority order (check on the current one), 미지정, and the list note. */
  private openKindPicker(e: MouseEvent): void {
    const fm = this.detail?.doc.frontmatter;
    if (!fm || this.editing > 0) return;
    const host = this.ctx.host;
    const kinds = host.index.kinds().kinds;
    const current = fm.meetingKind;
    const isUnset = current === null || normalizeForCompare(current) === normalizeForCompare(KIND_UNSET);
    const found = current !== null && !isUnset ? kindByName(kinds, current) : null;
    const m = new Menu();
    if (current !== null && !isUnset && !found) {
      m.addItem((i) => i.setTitle(`${current} (목록에 없음)`).setChecked(true).setDisabled(true));
    }
    for (const k of kinds) {
      m.addItem((i) =>
        i
          .setTitle(k.name)
          .setChecked(found?.name === k.name)
          .onClick(() => void this.setKind(k.name)),
      );
    }
    m.addSeparator();
    m.addItem((i) =>
      i
        .setTitle(KIND_UNSET)
        .setChecked(isUnset && current !== null)
        .onClick(() => void this.setKind(KIND_UNSET)),
    );
    m.addSeparator();
    m.addItem((i) =>
      i
        .setTitle('유형 목록 편집…')
        .setIcon('list-checks')
        .onClick(() => {
          ensureKindsNote(host.buildDeps())
            .then((p) => host.actions.openNoteFile(p))
            .catch((err) => noticeError('회의 유형 노트를 열지 못했습니다', err));
        }),
    );
    m.showAtMouseEvent(e);
  }

  private async setKind(kind: string): Promise<void> {
    const fm = this.detail?.doc.frontmatter;
    if (!fm || !guardWriting(this.ctx.host, this.route.path)) return;
    const cur = fm.meetingKind;
    if (cur !== null && normalizeForCompare(cur) === normalizeForCompare(kind)) return; // the current value: nothing to do
    try {
      this.noteWrite();
      const r = await changeMeetingKind(this.ctx.host.buildDeps(), this.route.path, kind);
      offerUndo(this.ctx.host, r.undo, `유형을 ‘${kind}’(으)로 바꿨습니다.`);
      this.noteWrite();
      await this.load(true);
    } catch (err) {
      noticeError('유형을 바꾸지 못했습니다', err);
    }
  }

  private async finishMove(): Promise<void> {
    const fm = this.detail?.doc.frontmatter;
    if (!fm || !guardWriting(this.ctx.host, this.route.path)) return;
    try {
      const r = await moveMeetingToProject(this.ctx.host.buildDeps(), this.route.path, fm.project ?? UNSORTED_PROJECT);
      new Notice('프로젝트 이동을 마쳤습니다.', 5000);
      for (const l of [...r.removal, ...r.warnings]) new Notice(l, 10000);
      this.noteWrite();
      void this.load(true);
    } catch (e) {
      noticeError('프로젝트 이동을 마치지 못했습니다', e);
    }
  }

  private renameTitle(): void {
    const d = this.detail;
    if (!d) return;
    void promptRenameMeeting(this.ctx.host, this.route.path, d.doc.frontmatter.title, () => {
      this.noteWrite();
      void this.load(true);
    });
  }

  // ---------------------------------------------------------------- data

  private async load(silent: boolean): Promise<void> {
    const body = this.bodyEl;
    if (!body) return;
    const seq = ++this.seq;
    const { ctx } = this;
    if (!silent) {
      body.empty();
      for (let i = 0; i < 3; i++) body.createDiv({ cls: 'r2p-skel' });
    }
    try {
      const detail = await loadMeetingDetail(ctx.host.buildDeps(), this.route.path);
      if (this.disposed || seq !== this.seq) return;
      const keep = silent && this.detail !== null ? this.captureUiState() : null;
      this.detail = detail;
      await this.showDetail(keep);
    } catch (e) {
      if (this.disposed || seq !== this.seq) return;
      this.detail = null;
      this.disposeTabs();
      body.empty();
      this.tabsEl = null;
      this.titleEl?.setText('');
      if (e instanceof NoteNotFoundError) {
        emptyState(body, '회의 노트를 찾을 수 없습니다.', '삭제되었거나 옮겨졌을 수 있습니다.');
        textButton(body, '목록으로', () => ctx.up());
      } else {
        renderError(body, e, { retry: () => void this.load(false) });
      }
    }
  }

  private captureUiState(): { scroll: number; query: string } {
    this.scrollPos.set(this.route.tab, this.scroller().scrollTop);
    return { scroll: this.scroller().scrollTop, query: this.transcript?.getQuery() ?? '' };
  }

  // ---------------------------------------------------------------- detail

  private async showDetail(keep: { scroll: number; query: string } | null): Promise<void> {
    const d = this.detail;
    const body = this.bodyEl;
    if (!d || !body) return;
    const fm = d.doc.frontmatter;
    this.disposeTabs();
    this.titleObserver?.disconnect();
    body.empty();
    this.bannerEl = null;
    this.titleEl?.setText(fm.title);
    this.titleEl?.setAttr('title', fm.title);

    // Meta block (scrolls away; the topbar title fades in once the heading is out of view).
    const meta = body.createDiv({ cls: 'r2p-meta' });
    if (fm.movingFrom) {
      const banner = meta.createDiv({ cls: 'r2p-banner r2p-banner-warn', attr: { role: 'alert' } });
      banner.createSpan({ text: `프로젝트 이동이 끝나지 않았습니다 (‘${fm.movingFrom}’ → ‘${fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : '미분류'}’).` });
      textButton(banner, '마저 옮기기', () => void this.finishMove(), { icon: 'folder-input' });
    }
    const h = meta.createEl('h2', { cls: 'r2p-detail-title', text: fm.title, attr: { role: 'button', tabindex: '0', title: '제목 바꾸기' } });
    h.addEventListener('click', () => this.renameTitle());
    h.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.renameTitle();
      }
    });
    const when = formatMeetingDate(fm.date, fm.start);
    meta.createDiv({ cls: 'r2p-detail-when', text: fm.durationMin ? `${when} · ${formatMinutes(fm.durationMin)}` : when });
    const chips = meta.createDiv({ cls: 'r2p-people' });
    const project = fm.project;
    if (project === null || project === UNSORTED_PROJECT) {
      pill(chips, '미분류', 'muted');
      if (fm.suggestedProject) pill(chips, `추천: ${fm.suggestedProject}`, 'accent');
      textButton(
        chips,
        '프로젝트 지정',
        () =>
          openAssignProject(this.ctx.host, {
            meetingPath: this.route.path,
            meetingTitle: fm.title,
            suggestion: fm.suggestedProject ?? null,
            onDone: () => {
              this.noteWrite();
              void this.load(true);
            },
          }),
        { icon: 'folder-input', cls: 'r2p-assign-btn' },
      );
    } else {
      const link = chips.createEl('button', { cls: 'r2p-pill is-accent r2p-pill-link', text: fm.projectAuto ? `${project} (자동)` : project, attr: { type: 'button', title: '프로젝트 화면 열기' } });
      link.createSpan({ cls: 'r2p-projlink-chev', text: '›' });
      link.addEventListener('click', () => this.ctx.navigate({ screen: 'project', name: project }, 'push'));
      // while a move is unfinished only '마저 옮기기' (the banner) may change anything
      if (!fm.movingFrom) textButton(chips, '바꾸기', () => this.openMove(), { icon: 'folder-input', cls: 'r2p-assign-btn' });
    }
    const kind = fm.meetingKind;
    if (kind === null || normalizeForCompare(kind) === normalizeForCompare(KIND_UNSET)) pill(chips, '유형 미지정', 'muted');
    else pill(chips, fm.meetingKindAuto ? `${kind} (자동)` : kind, 'accent');
    textButton(chips, '유형 바꾸기', (e) => this.openKindPicker(e), { icon: 'tag', cls: 'r2p-assign-btn r2p-kind-btn' });
    if (fm.titleAuto) pill(chips, '자동 제목', 'muted');
    if (fm.status === 'reviewed') pill(chips, '검토 완료');
    const colors = d.transcript ? speakerColorMap(d.transcript) : new Map<string, number>();
    const avatars = avatarLabels([...fm.attendees, ...[...colors.keys()].filter((k) => k !== UNKNOWN_SPEAKER)]);
    this.avatars = avatars;
    for (const name of fm.attendees) {
      const chip = chips.createSpan({ cls: 'r2p-person' });
      const c = colors.get(name);
      chip.createSpan({ cls: c === undefined ? 'r2p-avatar' : `r2p-avatar r2p-c${c}`, text: avatars.get(name) ?? Array.from(name)[0] ?? '?' });
      chip.createSpan({ text: name });
    }
    if (fm.attendees.length > 0 && fm.attendeesInferred) chips.createSpan({ cls: 'r2p-hint', text: '(AI 추정)' });
    const warnings = d.doc.warnings.length;
    if (warnings > 0) {
      const w = meta.createEl('details', { cls: 'r2p-warn' });
      w.createEl('summary', { text: `확인할 점 ${warnings}개` });
      const ul = w.createEl('ul');
      for (const t of d.doc.warnings) ul.createEl('li', { text: t });
    }
    if (typeof IntersectionObserver !== 'undefined') {
      this.titleObserver = new IntersectionObserver(
        (entries) => {
          const visible = entries.some((e) => e.isIntersecting);
          this.titleEl?.toggleClass('is-visible', !visible);
        },
        { root: this.scroller(), threshold: 0 },
      );
      this.titleObserver.observe(h);
    }

    // Tabs.
    const states = tabStates({ hasTranscript: d.transcript !== null });
    const wanted = this.route.tab;
    const active = states.find((s) => s.tab === wanted && s.enabled)?.tab ?? 'summary';
    if (active !== wanted) {
      this.route = { ...this.route, tab: active };
      this.ctx.navigate(this.route, 'replace');
    }
    const tabs = body.createDiv({ cls: 'r2p-tabs', attr: { role: 'tablist' } });
    this.tabsEl = tabs;
    {
      for (const s of states) {
        const b = tabs.createEl('button', {
          cls: 'r2p-tab',
          text: s.tab === 'transcript' && d.doc.frontmatter.sourceKind === 'minutes' ? '원문' : TAB_LABELS[s.tab],
          attr: { role: 'tab', type: 'button', 'data-tab': s.tab, 'aria-selected': String(s.tab === active), tabindex: s.tab === active ? '0' : '-1' },
        });
        if (!s.enabled) {
          b.disabled = true;
          if (s.reason) b.title = s.reason;
        }
        b.addEventListener('click', () => void this.switchTab(s.tab));
        b.addEventListener('keydown', (e) => this.onTabKey(e, s.tab));
      }
    }
    this.tabsObserver?.disconnect();
    this.tabsObserver = new ResizeObserver(() => this.updateHeadVars());
    this.tabsObserver.observe(tabs);
    this.flowUnsub?.();
    this.flowUnsub = this.ctx.host.flows.subscribe(this.route.path, () => this.updateTabDots());
    this.updateTabDots();
    for (const s of states) {
      const pane = body.createDiv({ cls: 'r2p-tabpane', attr: { 'data-tab': s.tab, role: 'tabpanel' } });
      if (s.tab !== active) pane.setAttr('hidden', '');
      this.panes.set(s.tab, pane);
    }
    await this.mountTab(active, keep);
    if (keep && !this.disposed) this.scroller().scrollTop = this.scrollPos.get(active) ?? keep.scroll;
  }

  private onTabKey(e: KeyboardEvent, tab: MeetingTab): void {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const enabled = Array.from(this.tabsEl?.querySelectorAll<HTMLButtonElement>('.r2p-tab:not(:disabled)') ?? []);
    const at = enabled.findIndex((b) => b.dataset.tab === tab);
    if (at < 0) return;
    e.preventDefault();
    const next = enabled[(at + (e.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length];
    next.focus();
    void this.switchTab(next.dataset.tab as MeetingTab);
  }

  private async mountTab(tab: MeetingTab, keep: { scroll: number; query: string } | null = null): Promise<void> {
    const d = this.detail;
    const pane = this.panes.get(tab);
    if (!d || !pane || this.mounted.has(tab)) return;
    this.mounted.add(tab);
    if (tab === 'summary') {
      const redo = this.ctx.host.redo;
      this.redoSig = this.redoSignature();
      this.summary = new SummaryTab(this.ctx, d, {
        gotoTimestamp: d.transcript ? (sec) => void this.gotoTimestamp(sec) : null,
        onWrite: () => this.noteWrite(),
        onResummarize: d.transcript && !d.doc.frontmatter.movingFrom ? () => this.resummarize() : null,
        redo: {
          state: redo.state(this.route.path),
          manualRunning: redo.running(this.route.path) && redo.state(this.route.path).kind !== 'running',
          runNow: () => redo.runNow(this.route.path),
          decline: () => redo.decline(this.route.path),
          cancel: () => redo.cancel(this.route.path),
        },
      });
      await this.summary.render(pane);
    } else if (tab === 'transcript') {
      this.transcript = new TranscriptTab(this.ctx, d, {
        onSpeaker: (evt, label, row) => this.openSpeaker(evt, label, row),
        onFixTerm: (row, selected) => this.openFix(row, selected),
        onSuggestSplit: d.doc.frontmatter.sourceKind === 'minutes' ? undefined : () => this.suggestSplit(),
        avatars: this.avatars,
      });
      this.transcript.render(pane, { renderAll: (this.scrollPos.get('transcript') ?? 0) > 0 && keep !== null, query: keep?.query });
    } else if (tab === 'gpt') {
      this.gpt = new GptTab(this.ctx, d, {
        getSelection: () => this.transcript?.getSelection() ?? [],
        onWrite: () => this.noteWrite(),
        reload: () => void this.load(true),
        gotoTab: (x) => void this.switchTab(x),
      });
      this.gpt.render(pane);
    } else if (tab === 'ask') {
      this.ask = new AskTab(this.ctx, d, { onWrite: () => this.noteWrite(), reload: () => void this.load(true) });
      this.ask.render(pane);
    }
  }

  private async switchTab(tab: MeetingTab): Promise<void> {
    if (tab === this.route.tab || !this.panes.has(tab)) return;
    this.scrollPos.set(this.route.tab, this.scroller().scrollTop);
    this.route = { ...this.route, tab };
    this.ctx.navigate(this.route, 'replace');
    for (const [t, pane] of this.panes) {
      if (t === tab) pane.removeAttribute('hidden');
      else pane.setAttr('hidden', '');
    }
    this.tabsEl?.querySelectorAll<HTMLButtonElement>('.r2p-tab').forEach((b) => {
      const on = b.dataset.tab === tab;
      b.setAttr('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    await this.mountTab(tab);
    this.transcript?.cancelRangePick();
    if (tab === 'gpt') this.gpt?.refreshSelection();
    if (tab === 'ask') this.ask?.onShow();
    this.scroller().scrollTop = this.scrollPos.get(tab) ?? 0;
    this.updateHeadVars();
  }

  private async gotoTimestamp(sec: number): Promise<void> {
    await this.switchTab('transcript');
    window.requestAnimationFrame(() => this.transcript?.scrollToSec(sec));
  }

  // ---------------------------------------------------------------- edits and refresh guard

  private openFix(row: number | null, selected: string | null): void {
    const d = this.detail;
    if (!d || this.editing > 0) return;
    if (this.ctx.host.runner.writesVault() || this.ctx.host.runner.targets(this.route.path)) {
      new Notice('이 회의를 처리하는 중이라 지금은 고칠 수 없습니다.');
      return;
    }
    const utterance = row === null ? null : (d.transcript?.utterances[row]?.text ?? null);
    const project = d.doc.frontmatter.project;
    openFixTerm(this.ctx.host, {
      meetingPath: this.route.path,
      utterance,
      selected,
      project: project && project !== UNSORTED_PROJECT ? project : null,
      onDone: () => {
        this.noteWrite();
        void this.load(true);
      },
    });
  }

  private redoSignature(): string {
    const r = this.ctx.host.redo;
    const s = r.state(this.route.path);
    return `${s.kind}:${s.kind === 'scheduled' ? s.dueAt : s.kind === 'running' ? s.abortable : ''}:${r.running(this.route.path)}`;
  }

  private resummarize(): void {
    if (!this.detail || this.editing > 0) return;
    this.noteWrite();
    void runResummarize(
      this.ctx.host,
      this.route.path,
      () => {
        this.noteWrite();
        void this.load(true);
      },
      { label: redoLabel(this.detail.doc) },
    );
  }

  private openClovaSpeakers(): void {
    if (!this.detail || this.editing > 0) return;
    if (this.ctx.host.runner.writesVault() || this.ctx.host.runner.targets(this.route.path)) {
      new Notice(CLOVA_RUNNING_MSG, 6000);
      return;
    }
    if (this.ctx.host.flows.busy(this.route.path)) {
      new Notice(CLOVA_FLOW_MSG, 6000);
      return;
    }
    openClovaSpeakers(this.ctx.host, {
      meetingPath: this.route.path,
      onDone: () => {
        this.noteWrite();
        void this.load(true);
      },
    });
  }

  private noteWrite(): void {
    this.suppressUntil = Date.now() + 2500;
  }

  private suggestSplit(): void {
    const d = this.detail;
    if (!d || this.editing > 0) return;
    void runSplitSuggestions(this.ctx, {
      meetingPath: this.route.path,
      detail: d,
      onStart: () => {
        this.editing++;
        this.noteWrite();
      },
      onDone: () => {
        this.editing = Math.max(0, this.editing - 1);
        this.noteWrite();
        void this.load(true);
      },
    });
  }

  private openSpeaker(evt: MouseEvent, label: string, row?: UtteranceRow): void {
    const d = this.detail;
    if (!d || this.editing > 0) return;
    openSpeakerMenu(this.ctx, evt, {
      meetingPath: this.route.path,
      label,
      row: row ? { index: row.index, startSec: row.startSec } : undefined,
      detail: d,
      pickRangeEnd: this.transcript ? (start, cb) => this.transcript?.pickRangeEnd(start, cb) : undefined,
      onStart: () => {
        this.editing++;
        this.noteWrite();
      },
      onDone: () => {
        this.editing = Math.max(0, this.editing - 1);
        this.noteWrite();
        void this.load(true);
      },
    });
  }

  private busy(): boolean {
    const a = document.activeElement;
    const typing = a instanceof HTMLElement && this.bodyEl?.contains(a) === true && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT');
    return this.editing > 0 || (this.transcript?.hasSelection() ?? false) || typing;
  }

  /** A small dot on the GPT tab while a request runs or a proposal waits for review; on 질문 while a question runs. */
  private updateTabDots(): void {
    const f = this.ctx.host.flows;
    const s = f.get(this.route.path);
    const dots: Partial<Record<MeetingTab, boolean>> = {
      gpt: s.advice.phase === 'running' || s.advice.phase === 'ready',
      ask: s.ask.phase === 'running',
    };
    this.tabsEl?.querySelectorAll<HTMLButtonElement>('.r2p-tab').forEach((b) => b.toggleClass('has-dot', dots[b.dataset.tab as MeetingTab] === true));
  }

  private showBanner(): void {
    const body = this.bodyEl;
    if (!body || this.bannerEl) return;
    const b = createDiv({ cls: 'r2p-banner' });
    b.createSpan({ text: '노트가 바뀌었습니다.' });
    textButton(b, '지금 새로고침', () => {
      b.remove();
      this.bannerEl = null;
      void this.load(true);
    });
    body.prepend(b);
    this.bannerEl = b;
  }

  onFilesChanged(changed: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void {
    const cur = this.route.path;
    const moved = renamed.get(cur);
    if (moved) {
      this.route = { ...this.route, path: moved };
      this.ctx.navigate(this.route, 'replace');
      void this.load(true);
      return;
    }
    if (deleted.has(cur)) {
      void this.load(false);
      return;
    }
    const tp = this.detail?.doc.transcriptPath ?? null;
    if (!changed.has(cur) && !(tp !== null && changed.has(tp))) return;
    if (Date.now() < this.suppressUntil) return;
    if (this.busy()) this.showBanner();
    else void this.load(true);
  }

  onWidthChanged(_w: WidthClass): void {
    const wantSplit = this.ctx.width() === 'r2p-w-wide';
    if (wantSplit === this.split || this.disposed) return;
    const keep = this.detail ? this.captureUiState() : null;
    this.buildFrame();
    if (this.detail) {
      void this.showDetail(keep).then(() => {
        if (keep && !this.disposed) this.scroller().scrollTop = keep.scroll;
      });
    } else {
      void this.load(false);
    }
  }

  dispose(): void {
    this.disposed = true;
    // leaving the meeting starts a waiting automatic re-summary at once
    this.ctx.host.redo.leave(this.route.path);
    this.teardownFrame();
    this.ctx.root.removeClass('r2p-has-split');
  }
}
