import { MarkdownView, type Plugin } from 'obsidian';

/** Adds a header button "R2P 화면에서 보기" (icon 'layout-list') to Markdown views showing a meeting or transcript note. */
export class MeetingHeaderActions {
  private readonly buttons = new Map<MarkdownView, HTMLElement>();

  constructor(
    private readonly plugin: Plugin,
    private readonly isMeeting: (path: string) => boolean,
    private readonly onClick: (filePath: string) => void,
  ) {}

  register(): void {
    const ws = this.plugin.app.workspace;
    this.plugin.registerEvent(ws.on('file-open', () => this.refresh()));
    this.plugin.registerEvent(ws.on('active-leaf-change', () => this.refresh()));
    this.plugin.registerEvent(ws.on('layout-change', () => this.refresh()));
    this.refresh();
  }

  refresh(): void {
    const seen = new Set<MarkdownView>();
    for (const leaf of this.plugin.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      seen.add(view);
      const path = view.file?.path ?? '';
      const wanted = path !== '' && this.isMeeting(path);
      const el = this.buttons.get(view);
      if (wanted) {
        if (!el || !el.isConnected) {
          const btn = view.addAction('layout-list', 'R2P 화면에서 보기', () => this.onClick(view.file?.path ?? ''));
          btn.addClass('r2p-header-action');
          this.buttons.set(view, btn);
        }
      } else if (el) {
        el.remove();
        this.buttons.delete(view);
      }
    }
    for (const [view, el] of this.buttons) {
      if (!seen.has(view)) {
        el.remove();
        this.buttons.delete(view);
      }
    }
  }

  removeAll(): void {
    for (const el of this.buttons.values()) el.remove();
    this.buttons.clear();
  }
}
