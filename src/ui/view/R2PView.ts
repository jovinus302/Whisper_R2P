import {
  Component,
  ItemView,
  Menu,
  Platform,
  debounce,
  type TAbstractFile,
  type ViewStateResult,
  type WorkspaceLeaf,
} from 'obsidian';
import { widthClass, type WidthClass } from '../logic/layout';
import { HOME, parseRoute, routeKey, sameRoute, type Route } from '../logic/route';
import { VIEW_TYPE_R2P } from './constants';
import { GlossaryScreen } from './GlossaryScreen';
import { PeopleScreen } from './PeopleScreen';
import { HomeScreen } from './HomeScreen';
import { MeetingScreen } from './MeetingScreen';
import { ProjectScreen } from './ProjectScreen';
import { RadarScreen } from './RadarScreen';
import type { Screen, ScreenContext, ViewHost } from './types';

const WIDTH_CLASSES: WidthClass[] = ['r2p-w-narrow', 'r2p-w-medium', 'r2p-w-wide'];

export class R2PView extends ItemView {
  navigation = true;
  private route: Route = HOME;
  private lastHome: Route = HOME;
  private rootEl: HTMLElement | null = null;
  private screen: Screen | null = null;
  private child: Component | null = null;
  private observer: ResizeObserver | null = null;
  private width: WidthClass = 'r2p-w-medium';
  private readonly scroll = new Map<string, number>();
  private renderedKey: string | null = null;
  private renderSeq = 0;
  private readonly changed = new Set<string>();
  private readonly deleted = new Set<string>();
  private readonly renamed = new Map<string, string>();
  private readonly flush = debounce(() => this.flushChanges(), 400, true);

  constructor(
    leaf: WorkspaceLeaf,
    private readonly host: ViewHost,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_R2P;
  }

  getDisplayText(): string {
    return 'R2P 회의';
  }

  getIcon(): string {
    return 'mic';
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('r2p-view');
    this.rootEl = contentEl.createDiv({ cls: 'r2p-app' });
    if (Platform.isMobile) this.rootEl.addClass('r2p-touch');
    // Header action (also in the mobile "..." view menu): always a way back to the home screen.
    this.addAction('home', 'R2P 홈으로', () => this.navigate(this.lastHome, 'push'));
    this.applyWidth(widthClass(contentEl.clientWidth || 800), false);
    this.observer = new ResizeObserver(() => {
      const w = this.contentEl.clientWidth;
      if (w > 0) this.applyWidth(widthClass(w), true);
    });
    this.observer.observe(contentEl);

    const mc = this.app.metadataCache;
    this.registerEvent(
      mc.on('changed', (f) => {
        this.changed.add(f.path);
        this.flush();
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (f: TAbstractFile) => {
        this.deleted.add(f.path);
        this.flush();
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (f: TAbstractFile, oldPath: string) => {
        this.renamed.set(oldPath, f.path);
        this.flush();
      }),
    );
    await this.renderRoute();
  }

  async onClose(): Promise<void> {
    this.observer?.disconnect();
    this.observer = null;
    this.disposeScreen();
  }

  getState(): Record<string, unknown> {
    return { v: 1, route: this.route };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const raw = state && typeof state === 'object' ? (state as Record<string, unknown>).route : undefined;
    const next = parseRoute(raw);
    if (!sameRoute(next, this.route)) result.history = true;
    this.route = next;
    if (next.screen === 'home') this.lastHome = next;
    if (this.rootEl) await this.renderRoute();
    await super.setState(state, result);
  }

  onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);
    menu.addItem((i) => i.setTitle('새로고침').setIcon('refresh-cw').onClick(() => void this.renderRoute()));
    menu.addItem((i) => i.setTitle('R2P 메뉴 열기').setIcon('mic').onClick(() => this.host.actions.openHub()));
    menu.addItem((i) => i.setTitle('설정').setIcon('settings').onClick(() => this.host.actions.openSettings()));
  }

  navigate(route: Route, mode: 'push' | 'replace' = 'push'): void {
    if (mode === 'replace') {
      this.route = route;
      if (route.screen === 'home') this.lastHome = route;
      this.app.workspace.requestSaveLayout();
      return;
    }
    void this.leaf.setViewState({ type: VIEW_TYPE_R2P, active: true, state: { v: 1, route } });
  }

  private applyWidth(w: WidthClass, notify: boolean): void {
    const root = this.rootEl;
    if (!root) return;
    const changed = w !== this.width || !root.hasClass(w);
    for (const c of WIDTH_CLASSES) root.toggleClass(c, c === w);
    this.width = w;
    if (notify && changed) this.screen?.onWidthChanged?.(w);
  }

  private flushChanges(): void {
    const changed = new Set(this.changed);
    const deleted = new Set(this.deleted);
    const renamed = new Map(this.renamed);
    this.changed.clear();
    this.deleted.clear();
    this.renamed.clear();
    this.screen?.onFilesChanged?.(changed, deleted, renamed);
  }

  private disposeScreen(): void {
    try {
      this.screen?.dispose();
    } catch {
      // never block navigation
    }
    this.screen = null;
    if (this.child) {
      this.removeChild(this.child);
      this.child = null;
    }
  }

  private async renderRoute(): Promise<void> {
    const root = this.rootEl;
    if (!root) return;
    const seq = ++this.renderSeq;
    if (this.renderedKey !== null) this.scroll.set(this.renderedKey, this.contentEl.scrollTop);
    this.disposeScreen();
    root.empty();
    const child = new Component();
    this.addChild(child);
    this.child = child;
    const route = this.route;
    const ctx: ScreenContext = {
      host: this.host,
      navigate: (r, mode) => this.navigate(r, mode),
      up: () => this.navigate(this.lastHome, 'push'),
      width: () => this.width,
      component: child,
      scrollEl: this.contentEl,
      root,
    };
    const screen: Screen =
      route.screen === 'meeting'
        ? new MeetingScreen(ctx, route)
        : route.screen === 'project'
          ? new ProjectScreen(ctx, route)
          : route.screen === 'glossary'
            ? new GlossaryScreen(ctx)
            : route.screen === 'radar'
              ? new RadarScreen(ctx)
              : route.screen === 'people'
                ? new PeopleScreen(ctx)
                : new HomeScreen(ctx, route);
    this.screen = screen;
    this.renderedKey = routeKey(route);
    try {
      await screen.render();
    } catch (e) {
      root.createDiv({ cls: 'r2p-empty-hero', text: `화면을 그리지 못했습니다: ${e instanceof Error ? e.message : String(e)}` });
    }
    if (seq !== this.renderSeq) return;
    this.contentEl.scrollTop = route.screen === 'home' ? (this.scroll.get(routeKey(route)) ?? 0) : 0;
  }
}
