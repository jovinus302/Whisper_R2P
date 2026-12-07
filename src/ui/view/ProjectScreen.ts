import { Menu, MarkdownRenderer, Notice, setIcon } from 'obsidian';
import { contextPackText, setActionDone } from '../../app/meetingEdits';
import { loadProjectOverview, type ProjectOverview } from '../../app/meetingReadModel';
import { NoteNotFoundError, localDate, meetingNotePath, normalizeRoot, type ActionItem } from '../../vault';
import { actionDoneNotice, isOverdue } from '../logic/summaryView';
import { RunBar } from './RunPanel';
import { actionGroups, groupDecisionsByMonth, packCopiedText, packSizeHint, stateParagraphs } from '../logic/projectView';
import { noticeError, renderError, writeClipboard } from '../util';
import { emptyState, iconButton, textButton } from './dom';
import { MeetingList } from './HomeScreen';
import { kindFacets, type MeetingRow } from '../logic/meetingRows';
import type { Route } from '../logic/route';
import type { Screen, ScreenContext } from './types';

const ACTION_CAP = 8;

type ProjectRoute = Extract<Route, { screen: 'project' }>;

/** Project screen: where does it stand (state), what is owed (open actions), what was decided, its meetings, and the context pack. */
export class ProjectScreen implements Screen {
  private overview: ProjectOverview | null = null;
  private disposed = false;
  private runBar: RunBar | null = null;
  private seq = 0;
  private suppressUntil = 0;
  private bodyEl: HTMLElement | null = null;
  private meetingsEl: HTMLElement | null = null;
  private kindChipsEl: HTMLElement | null = null;
  private meetingsTitle: HTMLElement | null = null;
  private list: MeetingList | null = null;
  private unsubscribe: (() => void) | null = null;
  private packChars: number | null = null;
  private copying = false;
  private copiedTimer: number | null = null;
  private histOpen = false;
  private doneOpen = false;
  private showAllActions = false;

  constructor(
    private readonly ctx: ScreenContext,
    private route: ProjectRoute,
  ) {}

  private get name(): string {
    return this.route.name;
  }

  async render(): Promise<void> {
    const { ctx } = this;
    const root = ctx.root;
    root.empty();
    const header = root.createDiv({ cls: 'r2p-header r2p-mhead' });
    const top = header.createDiv({ cls: 'r2p-topbar' });
    iconButton(top, 'arrow-left', '목록으로', () => ctx.up());
    top.createSpan({ cls: 'r2p-topbar-title is-visible', text: this.name, attr: { title: this.name } });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    textButton(actions, '노트 열기', () => ctx.host.actions.openNoteFile(this.overview?.context.path ?? ''), { icon: 'file-text', cls: 'r2p-open-note' });
    iconButton(actions, 'more-vertical', '더 보기', (e) => this.showMore(e));
    this.runBar = new RunBar(header.createDiv({ cls: 'r2p-runbar-wrap' }), ctx.host, {
      openMeeting: (path, tab) => ctx.navigate({ screen: 'meeting', path, tab }, 'push'),
      openHome: () => ctx.up(),
    });
    this.bodyEl = root.createDiv({ cls: 'r2p-body r2p-project' });
    this.unsubscribe = ctx.host.index.subscribe(() => {
      if (!this.disposed) this.renderMeetings();
    });
    await this.load(false);
  }

  private showMore(e: MouseEvent): void {
    const o = this.overview;
    const m = new Menu();
    if (o?.packExists) m.addItem((i) => i.setTitle('맥락 팩 노트 열기').setIcon('file-text').onClick(() => this.ctx.host.actions.openNoteFile(o.packPath)));
    m.addItem((i) => i.setTitle('새로고침').setIcon('refresh-cw').onClick(() => void this.load(true)));
    m.showAtMouseEvent(e);
  }

  // ---------------------------------------------------------------- data

  private async load(silent: boolean): Promise<void> {
    const body = this.bodyEl;
    if (!body) return;
    const seq = ++this.seq;
    const { ctx } = this;
    const scroll = ctx.scrollEl.scrollTop;
    if (!silent) {
      body.empty();
      for (let i = 0; i < 3; i++) body.createDiv({ cls: 'r2p-skel' });
    }
    try {
      const deps = ctx.host.buildDeps();
      const overview = await loadProjectOverview(deps, this.name);
      let chars: number | null = null;
      if (overview?.packExists) {
        try {
          chars = (await deps.vault.read(overview.packPath))?.length ?? null;
        } catch {
          chars = null;
        }
      }
      if (this.disposed || seq !== this.seq) return;
      this.overview = overview;
      this.packChars = chars;
      if (overview === null) {
        body.empty();
        emptyState(body, '프로젝트 노트를 찾을 수 없습니다.', '삭제되었거나 이름이 바뀌었을 수 있습니다.');
        textButton(body, '목록으로', () => ctx.up());
        return;
      }
      this.show(overview);
      if (silent) ctx.scrollEl.scrollTop = scroll;
    } catch (e) {
      if (this.disposed || seq !== this.seq) return;
      this.overview = null;
      body.empty();
      if (e instanceof NoteNotFoundError) {
        emptyState(body, '프로젝트 노트를 찾을 수 없습니다.');
        textButton(body, '목록으로', () => ctx.up());
      } else {
        renderError(body, e, { retry: () => void this.load(false) });
      }
    }
  }

  // ---------------------------------------------------------------- view

  private meetingPathOf(note: string): string {
    const row = this.ctx.host.index.rows().find((r) => r.name === note);
    return row?.path ?? meetingNotePath(normalizeRoot(this.ctx.host.settings.rootFolder), note);
  }

  private openMeeting(note: string): void {
    this.ctx.navigate({ screen: 'meeting', path: this.meetingPathOf(note), tab: 'summary' }, 'push');
  }

  private sourceLink(parent: HTMLElement, note: string, prefix = '출처 '): void {
    // The note name is the link target; the label shows the (possibly corrected) title.
    const label = this.ctx.host.index.rows().find((r) => r.name === note)?.title ?? note;
    const b = parent.createEl('button', { cls: 'r2p-link-btn r2p-source-link', text: `${prefix}${label}`, attr: { type: 'button', title: note } });
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openMeeting(note);
    });
  }

  private show(o: ProjectOverview): void {
    const body = this.bodyEl;
    if (!body) return;
    this.list?.dispose();
    this.list = null;
    body.empty();
    const today = localDate(new Date());
    const groups = actionGroups(o.open, today);

    // Hero: numbers + the context pack.
    const hero = body.createDiv({ cls: 'r2p-card r2p-proj-hero' });
    const stats = hero.createDiv({ cls: 'r2p-proj-stats' });
    const stat = (n: number, label: string, cls = ''): void => {
      const s = stats.createDiv({ cls: `r2p-stat ${cls}`.trim() });
      s.createDiv({ cls: 'r2p-stat-n', text: String(n) });
      s.createDiv({ cls: 'r2p-stat-l', text: label });
    };
    stat(o.open.length, '열린 할 일', o.open.length > 0 ? 'is-warn' : '');
    stat(groups.overdue.length, '기한 지남', groups.overdue.length > 0 ? 'is-error' : '');
    stat(o.decisions.length, '결정');
    stat(this.ctx.host.index.rows().filter((r) => r.project === this.name).length, '회의');
    const pack = hero.createDiv({ cls: 'r2p-proj-pack' });
    const copy = pack.createEl('button', { cls: 'mod-cta r2p-bigbtn r2p-pack-btn', attr: { type: 'button' } });
    const icon = copy.createSpan({ cls: 'r2p-btn-icon' });
    setIcon(icon, 'copy');
    const label = copy.createSpan({ text: '맥락 팩 복사' });
    const hintEl = hero.createDiv({ cls: 'r2p-hint r2p-pack-hint' });
    copy.addEventListener('click', () => void this.copyPack(copy, icon, label, hintEl));
    textButton(pack, '이 프로젝트 회의 보기', () => this.ctx.navigate({ screen: 'home', query: '', project: this.name, kind: null }, 'push'), { icon: 'list' });
    this.paintHint(hintEl);

    const grid = body.createDiv({ cls: 'r2p-proj-grid' });
    const main = grid.createDiv({ cls: 'r2p-proj-main' });
    const rail = grid.createDiv({ cls: 'r2p-proj-side' });
    const card = (parent: HTMLElement, order: number, title: string, count?: number): HTMLElement => {
      const c = parent.createDiv({ cls: 'r2p-card' });
      c.style.order = String(order);
      const h = c.createEl('h3', { cls: 'r2p-card-title' });
      h.createSpan({ text: title });
      if (count !== undefined) h.createSpan({ cls: 'r2p-count', text: String(count) });
      return c;
    };

    // 1. State
    const st = card(main, 1, '현재 상태');
    if (stateParagraphs(o.context.state).length === 0) {
      st.createDiv({ cls: 'r2p-empty-line', text: '아직 정리된 현재 상태가 없습니다. 회의가 쌓이면 채워집니다.' });
    } else {
      // The state is written as short bullet lines; render it as markdown.
      const md = st.createDiv({ cls: 'r2p-md markdown-rendered r2p-state-md' });
      void MarkdownRenderer.render(this.ctx.host.app, o.context.state, md, o.context.path, this.ctx.component);
    }
    const updated = o.context.updated ? `${String(o.context.updated).slice(0, 10)} 갱신` : '';
    if (updated !== '' || o.context.stateSource) {
      const m = st.createDiv({ cls: 'r2p-hint r2p-state-meta' });
      m.appendText(updated);
      if (o.context.stateSource) {
        if (updated !== '') m.appendText(' · ');
        if (o.context.stateSource.startsWith('advice:')) m.appendText('출처 GPT 조언');
        else this.sourceLink(m, o.context.stateSource);
      }
    }
    if (o.context.stateHistory.length > 0) {
      const d = st.createEl('details', { cls: 'r2p-details' });
      if (this.histOpen) d.setAttr('open', '');
      d.addEventListener('toggle', () => (this.histOpen = d.open));
      d.createEl('summary', { text: `이전 상태 ${o.context.stateHistory.length}개` });
      const hist = [...o.context.stateHistory].sort((a, b) => b.replacedAt.localeCompare(a.replacedAt));
      for (const h of hist) {
        const item = d.createDiv({ cls: 'r2p-hist' });
        item.createDiv({ cls: 'r2p-hint', text: `${h.replacedAt.slice(0, 10)} 이전` });
        item.createDiv({ cls: 'r2p-hist-text', text: h.text });
      }
    }

    // 2. Open actions
    const ac = card(rail, 0, '열린 할 일', o.open.length);
    if (o.open.length === 0) ac.createDiv({ cls: 'r2p-empty-line', text: '열린 할 일이 없습니다.' });
    const showTitles = groups.overdue.length + groups.dueSoon.length > 0;
    let budget = this.showAllActions ? Number.MAX_SAFE_INTEGER : ACTION_CAP;
    const grp = (title: string, items: ActionItem[], cls: string): void => {
      const shown = items.slice(0, Math.max(0, budget));
      budget -= shown.length;
      if (shown.length === 0) return;
      const g = ac.createDiv({ cls: `r2p-agroup ${cls}`.trim() });
      if (showTitles) g.createDiv({ cls: 'r2p-agroup-title', text: title });
      for (const a of shown) this.renderAction(g, a, today);
    };
    grp('기한 지남', groups.overdue, 'is-overdue');
    grp('7일 안', groups.dueSoon, 'is-soon');
    grp('그 외', groups.rest, '');
    if (!this.showAllActions && o.open.length > ACTION_CAP) {
      const more = textButton(ac, `나머지 ${o.open.length - ACTION_CAP}개 더 보기`, () => {
        this.showAllActions = true;
        this.show(o);
      });
      more.addClass('r2p-actions-more');
    }
    if (o.done.length > 0) {
      const d = ac.createEl('details', { cls: 'r2p-details' });
      if (this.doneOpen) d.setAttr('open', '');
      d.addEventListener('toggle', () => (this.doneOpen = d.open));
      d.createEl('summary', { text: `완료된 항목 ${o.done.length}` });
      for (const a of o.done) {
        const row = d.createDiv({ cls: 'r2p-action is-done' });
        const box = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': a.task } });
        box.checked = true;
        box.disabled = true;
        const b = row.createDiv({ cls: 'r2p-action-body' });
        b.createDiv({ cls: 'r2p-action-task', text: a.task });
        const meta = b.createDiv({ cls: 'r2p-action-meta' });
        if (a.doneDate) meta.createSpan({ cls: 'r2p-pill is-muted', text: `${a.doneDate} 완료` });
        if (a.sourceNote) this.sourceLink(meta, a.sourceNote);
      }
    }

    // 3. Decisions
    const dc = card(main, 2, '결정 로그', o.decisions.length);
    if (o.decisions.length === 0) dc.createDiv({ cls: 'r2p-empty-line', text: '기록된 결정이 없습니다.' });
    for (const g of groupDecisionsByMonth(o.decisions)) {
      dc.createDiv({ cls: 'r2p-agroup-title', text: g.label });
      for (const dec of g.items) {
        const item = dc.createDiv({ cls: 'r2p-dec' });
        item.createDiv({ cls: 'r2p-dec-date', text: dec.date.slice(5) });
        const t = item.createDiv({ cls: 'r2p-dec-body' });
        t.createDiv({ cls: 'r2p-dec-text', text: dec.text });
        if (dec.sourceNote) this.sourceLink(t, dec.sourceNote);
      }
    }

    // 4. Meetings
    const mc = card(rail, 3, '회의');
    mc.addClass('r2p-proj-meetings');
    this.meetingsTitle = mc.querySelector<HTMLElement>('.r2p-card-title');
    this.kindChipsEl = mc.createDiv({ cls: 'r2p-filter-chips r2p-kind-chips r2p-proj-kind-chips' });
    this.meetingsEl = mc.createDiv({ cls: 'r2p-list' });
    this.renderMeetings();

    // 5. Glossary (collapsed)
    if (o.context.glossary.trim() !== '') {
      const gc = card(rail, 4, '용어집');
      const d = gc.createEl('details', { cls: 'r2p-details' });
      d.createEl('summary', { text: '펼쳐서 보기' });
      const md = d.createDiv({ cls: 'r2p-md markdown-rendered' });
      void MarkdownRenderer.render(this.ctx.host.app, o.context.glossary, md, o.context.path, this.ctx.component);
    }
  }

  private renderMeetings(): void {
    const el = this.meetingsEl;
    if (!el || !el.isConnected) return;
    const { index } = this.ctx.host;
    this.list?.dispose();
    this.list = null;
    el.empty();
    const rows = index.rows().filter((r) => r.project === this.name);
    this.renderKindChips(rows);
    this.meetingsTitle?.querySelector('.r2p-count')?.remove();
    if (rows.length > 0) this.meetingsTitle?.createSpan({ cls: 'r2p-count', text: String(rows.length) });
    if (!index.ready()) {
      el.createDiv({ cls: 'r2p-empty-line', text: '불러오는 중…' });
      return;
    }
    if (rows.length === 0) {
      el.createDiv({ cls: 'r2p-empty-line', text: '이 프로젝트에 연결된 회의가 없습니다.' });
      return;
    }
    this.list = new MeetingList(this.ctx, el, { compact: true, filter: { query: '', project: this.name, kind: this.route.kind ?? null } });
  }

  /** Project x kind filter: chips with the kind counts of THIS project's meetings (only when some meeting has a kind). */
  private renderKindChips(rows: MeetingRow[]): void {
    const el = this.kindChipsEl;
    if (!el || !el.isConnected) return;
    el.empty();
    const kinds = this.ctx.host.index.kinds().kinds;
    if (kinds.length === 0 || !rows.some((r) => r.kind !== null)) return;
    el.createSpan({ cls: 'r2p-facet-group-label', text: '유형' });
    for (const f of kindFacets(rows, kinds)) {
      const b = el.createEl('button', { cls: 'r2p-filter-chip r2p-kind-chip', attr: { type: 'button' } });
      if (f.key === (this.route.kind ?? null)) b.addClass('is-selected');
      b.createSpan({ cls: 'r2p-facet-label', text: f.label });
      b.createSpan({ cls: 'r2p-facet-count', text: String(f.count) });
      b.addEventListener('click', () => {
        this.route = f.key === null ? { screen: 'project', name: this.name } : { screen: 'project', name: this.name, kind: f.key };
        this.ctx.navigate(this.route, 'replace');
        this.renderMeetings();
      });
    }
  }

  private renderAction(parent: HTMLElement, a: ActionItem, today: string): void {
    const row = parent.createEl('label', { cls: 'r2p-action' });
    const box = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': a.task } });
    const body = row.createDiv({ cls: 'r2p-action-body' });
    body.createDiv({ cls: 'r2p-action-task', text: a.task });
    const meta = body.createDiv({ cls: 'r2p-action-meta' });
    const owner = a.owner?.trim() ?? '';
    if (owner !== '') meta.createSpan({ cls: 'r2p-pill', text: `${owner}${a.ownerInferred ? ' (추정)' : ''}` });
    if (a.due) {
      const over = isOverdue(a.due, false, today);
      meta.createSpan({ cls: over ? 'r2p-pill is-error' : 'r2p-pill', text: `${a.due}${over ? ' 지남' : ''}` });
    }
    if (a.sourceNote) this.sourceLink(meta, a.sourceNote);
    box.addEventListener('change', () => {
      if (box.checked) void this.tick(a, row, box);
    });
  }

  private async tick(a: ActionItem, row: HTMLElement, box: HTMLInputElement): Promise<void> {
    const { ctx } = this;
    box.disabled = true;
    row.addClass('is-saving');
    this.suppressUntil = Date.now() + 2500;
    try {
      const deps = ctx.host.buildDeps();
      let meetingPath: string | null = null;
      if (a.sourceNote) {
        const p = this.meetingPathOf(a.sourceNote);
        if (await deps.vault.exists(p)) meetingPath = p;
      }
      const r = await setActionDone(deps, { actionId: a.id, meetingPath, project: this.name });
      if (!r.meetingUpdated && !r.projectUpdated) {
        new Notice(r.warnings.length > 0 ? r.warnings.join(' ') : '변경된 내용이 없습니다.', 8000);
        row.removeClass('is-saving');
        box.checked = false;
        box.disabled = false;
        return;
      }
      new Notice(actionDoneNotice(a.task, r), r.warnings.length > 0 ? 10000 : 5000);
      for (const w of r.warnings) new Notice(w, 10000);
      this.suppressUntil = Date.now() + 2500;
      await this.load(true);
    } catch (e) {
      row.removeClass('is-saving');
      box.checked = false;
      box.disabled = false;
      noticeError('완료로 표시하지 못했습니다', e);
    }
  }

  // ---------------------------------------------------------------- context pack

  private paintHint(el: HTMLElement): void {
    const size = this.packChars !== null ? ` 현재 ${packSizeHint(this.packChars)}.` : '';
    el.setText(`프로젝트 상태, 결정, 열린 할 일, 최근 회의를 한 덩어리로 복사합니다. ChatGPT/Claude 대화 첫머리에 붙여넣으세요.${size}`);
  }

  private async copyPack(btn: HTMLButtonElement, icon: HTMLElement, label: HTMLElement, hint: HTMLElement): Promise<void> {
    if (this.copying) return;
    this.copying = true;
    if (this.copiedTimer !== null) window.clearTimeout(this.copiedTimer);
    btn.disabled = true;
    btn.removeClass('is-copied');
    setIcon(icon, 'copy');
    label.setText('맥락 팩 만드는 중…');
    this.suppressUntil = Date.now() + 2500;
    try {
      const r = await contextPackText(this.ctx.host.buildDeps(), this.name);
      this.suppressUntil = Date.now() + 2500;
      this.packChars = r.chars;
      this.paintHint(hint);
      if (await writeClipboard(r.text)) {
        new Notice(packCopiedText(r.chars), 6000);
        setIcon(icon, 'check');
        label.setText('복사됨');
        btn.addClass('is-copied');
        this.copiedTimer = window.setTimeout(() => {
          if (this.disposed) return;
          setIcon(icon, 'copy');
          label.setText('맥락 팩 복사');
          btn.removeClass('is-copied');
        }, 2500);
      } else {
        new Notice('클립보드에 복사하지 못했습니다. 더 보기에서 맥락 팩 노트를 열어 직접 복사해 주세요.', 10000);
        label.setText('맥락 팩 복사');
      }
    } catch (e) {
      label.setText('맥락 팩 복사');
      noticeError('맥락 팩을 만들지 못했습니다', e);
    } finally {
      btn.disabled = false;
      this.copying = false;
    }
  }

  // ---------------------------------------------------------------- refresh

  onFilesChanged(changed: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void {
    const o = this.overview;
    const path = o?.context.path;
    if (!o || !path) {
      if ([...changed].some((p) => p.endsWith(`/${this.name}.md`))) void this.load(true);
      return;
    }
    if (deleted.has(path) || renamed.has(path)) {
      void this.load(false);
      return;
    }
    if (!changed.has(path) && !changed.has(o.packPath)) return;
    if (Date.now() < this.suppressUntil) return;
    void this.load(true);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.runBar?.dispose();
    this.runBar = null;
    this.list?.dispose();
    this.list = null;
    if (this.copiedTimer !== null) window.clearTimeout(this.copiedTimer);
  }
}
