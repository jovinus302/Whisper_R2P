import { MarkdownRenderer } from 'obsidian';
import { loadMeeting } from '../../app';
import { UNSORTED_PROJECT, NoteNotFoundError, unwikilink } from '../../vault';
import { formatMeetingDate, formatMinutes } from '../logic/meetingRows';
import type { Route } from '../logic/route';
import { renderError } from '../util';
import { emptyState, iconButton, pill, textButton } from './dom';
import type { Screen, ScreenContext } from './types';

type MeetingRoute = Extract<Route, { screen: 'meeting' }>;

/** M1 preview: header, meeting facts and the rendered 정리본. M2 replaces the body with tabs. */
export class MeetingScreen implements Screen {
  private bodyEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private disposed = false;
  private seq = 0;

  constructor(
    private readonly ctx: ScreenContext,
    private route: MeetingRoute,
  ) {}

  async render(): Promise<void> {
    const { ctx } = this;
    const header = ctx.root.createDiv({ cls: 'r2p-header' });
    const top = header.createDiv({ cls: 'r2p-topbar' });
    iconButton(top, 'arrow-left', '회의 목록', () => ctx.up());
    this.titleEl = top.createSpan({ cls: 'r2p-topbar-title', text: '회의' });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    iconButton(actions, 'file-text', '노트 열기', () => ctx.host.actions.openNoteFile(this.route.path));
    this.bodyEl = ctx.root.createDiv({ cls: 'r2p-body r2p-detail' });
    await this.load();
  }

  private async load(): Promise<void> {
    const body = this.bodyEl;
    if (!body) return;
    const seq = ++this.seq;
    const { ctx } = this;
    const path = this.route.path;
    try {
      const { doc } = await loadMeeting(ctx.host.buildDeps(), path);
      if (this.disposed || seq !== this.seq) return;
      body.empty();
      const fm = doc.frontmatter;
      this.titleEl?.setText(fm.title);

      const head = body.createDiv({ cls: 'r2p-detail-head' });
      head.createEl('h2', { cls: 'r2p-detail-title', text: fm.title });
      const when = formatMeetingDate(fm.date, fm.start);
      head.createDiv({ cls: 'r2p-detail-when', text: fm.durationMin ? `${when} · ${formatMinutes(fm.durationMin)}` : when });
      const people = head.createDiv({ cls: 'r2p-people' });
      const project = fm.project ? unwikilink(fm.project) : null;
      if (project === null || project === UNSORTED_PROJECT) pill(people, '미분류', 'muted');
      else pill(people, project, 'accent');
      for (const a of fm.attendees) {
        const name = unwikilink(a);
        const chip = people.createSpan({ cls: 'r2p-person' });
        chip.createSpan({ cls: 'r2p-avatar', text: name.slice(0, 1) });
        chip.createSpan({ text: name });
      }
      if (fm.attendees.length > 0 && fm.attendeesInferred) people.createSpan({ cls: 'r2p-hint', text: '(AI 추정)' });

      const c = doc.canonical;
      const md = body.createDiv({ cls: 'r2p-md markdown-rendered' });
      if (c === null) {
        emptyState(md, '정리본이 없습니다.');
      } else if (c.origin.kind === 'placeholder') {
        renderError(md, { message: '요약을 만들지 못했습니다.', next: '전사는 저장되어 있습니다. 노트를 열어 안내를 확인해 주세요.', action: 'none', detail: '' });
      } else {
        await MarkdownRenderer.render(ctx.host.app, c.markdown, md, path, ctx.component);
      }
    } catch (e) {
      if (this.disposed || seq !== this.seq) return;
      body.empty();
      if (e instanceof NoteNotFoundError) {
        emptyState(body, '이 회의 노트가 삭제되었거나 옮겨졌습니다.');
        textButton(body, '목록으로', () => ctx.up());
      } else {
        renderError(body, e);
      }
    }
  }

  onFilesChanged(changed: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void {
    const cur = this.route.path;
    const moved = renamed.get(cur);
    if (moved) {
      this.route = { ...this.route, path: moved };
      this.ctx.navigate(this.route, 'replace');
      void this.load();
    } else if (deleted.has(cur) || changed.has(cur)) {
      void this.load();
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}
