import { Menu, Notice } from 'obsidian';
import { deletePerson, findPeopleUsage, trashUnusedStubs, type PersonUsage } from '../../app/people';
import { normalizeRoot, personKey, readPeople, type PersonNote } from '../../vault';
import { confirmModal } from '../ConfirmModal';
import { deleteBlockedBody, deleteConfirmBody, filterPeople, usageText } from '../logic/people';
import { noticeError } from '../util';
import { emptyState, iconButton, pill } from './dom';
import { openPersonRename } from './PersonRenameModal';
import type { Screen, ScreenContext } from './types';

const RELOAD_DEBOUNCE_MS = 500;
const BUSY = '지금 회의를 처리하는 중입니다. 끝난 뒤 다시 시도해 주세요.';

/** 사람: the People notes with their usage; delete (to the trash), clean up unused stubs, rename everywhere. */
export class PeopleScreen implements Screen {
  private people: PersonNote[] = [];
  private usage = new Map<string, PersonUsage>();
  private query = '';
  private scan: { i: number; n: number } | null = null;
  private bannerEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private disposed = false;
  private seq = 0;
  private timer: number | null = null;
  private signal = { cancelled: false };

  constructor(private readonly ctx: ScreenContext) {}

  async render(): Promise<void> {
    const { ctx } = this;
    const root = ctx.root;
    root.empty();
    const header = root.createDiv({ cls: 'r2p-header r2p-mhead' });
    const top = header.createDiv({ cls: 'r2p-topbar' });
    iconButton(top, 'arrow-left', '목록으로', () => ctx.up());
    top.createSpan({ cls: 'r2p-topbar-title is-visible', text: '사람' });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    iconButton(actions, 'refresh-cw', '새로고침', () => void this.load());

    const body = root.createDiv({ cls: 'r2p-body r2p-glossary r2p-people' });
    this.bannerEl = body.createDiv({ cls: 'r2p-glossary-banners' });
    const search = body.createEl('input', {
      type: 'search',
      cls: 'r2p-search',
      attr: { placeholder: '이름 찾기', enterkeyhint: 'search', 'aria-label': '이름 찾기' },
    });
    search.addEventListener('input', () => {
      this.query = search.value;
      this.paintList();
    });
    this.listEl = body.createDiv({ cls: 'r2p-glossary-list' });
    await this.load();
  }

  onFilesChanged(changed: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void {
    const folder = `${normalizeRoot(this.ctx.host.settings.rootFolder)}/People/`;
    const hit = [...changed, ...deleted, ...renamed.keys(), ...renamed.values()].some((p) => p.startsWith(folder));
    if (!hit) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.load();
    }, RELOAD_DEBOUNCE_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.signal.cancelled = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private async load(): Promise<void> {
    const seq = ++this.seq;
    this.signal.cancelled = true;
    const signal = { cancelled: false };
    this.signal = signal;
    const host = this.ctx.host;
    try {
      const root = normalizeRoot(host.settings.rootFolder);
      this.people = await readPeople(host.buildDeps().vault, root);
    } catch (e) {
      if (!this.disposed) noticeError('사람 목록을 읽지 못했습니다', e);
      return;
    }
    if (this.disposed || seq !== this.seq) return;
    this.usage = new Map();
    this.scan = this.people.length > 0 ? { i: 0, n: 0 } : null;
    this.paint();
    if (this.people.length === 0) return;
    try {
      const u = await findPeopleUsage(
        host.buildDeps(),
        this.people.map((p) => p.name),
        {
          signal,
          onProgress: (i, n) => {
            if (this.disposed || seq !== this.seq || signal.cancelled) return;
            this.scan = { i, n };
            this.paintBanner();
          },
        },
      );
      if (this.disposed || seq !== this.seq || signal.cancelled) return;
      this.usage = u;
    } catch (e) {
      if (!this.disposed) noticeError('사용처를 확인하지 못했습니다', e);
    }
    if (this.disposed || seq !== this.seq || signal.cancelled) return;
    this.scan = null;
    this.paint();
  }

  private paint(): void {
    this.paintBanner();
    this.paintList();
  }

  private unusedStubs(): PersonNote[] {
    if (this.scan !== null) return [];
    const unreadable = [...this.usage.values()].some((u) => u.unreadable.length > 0);
    if (unreadable) return [];
    return this.people.filter((p) => {
      if (!p.stub) return false;
      const u = this.usage.get(personKey(p.name));
      return !!u && u.meetings.length === 0;
    });
  }

  private paintBanner(): void {
    const el = this.bannerEl;
    if (!el) return;
    el.empty();
    if (this.scan !== null) {
      el.createDiv({ cls: 'r2p-hint', text: this.scan.n > 0 ? `사용처 확인 중 ${this.scan.i}/${this.scan.n}` : '사용처 확인 중…' });
      return;
    }
    const unused = this.unusedStubs();
    if (unused.length > 0) {
      const b = el.createDiv({ cls: 'r2p-banner' });
      b.createSpan({ text: `쓰지 않는 빈 인물 노트 ${unused.length}개 ` });
      const btn = b.createEl('button', { text: '정리', cls: 'mod-cta', attr: { type: 'button' } });
      btn.addEventListener('click', () => void this.cleanup(unused));
    }
    if ([...this.usage.values()].some((u) => u.unreadable.length > 0)) {
      el.createDiv({ cls: 'r2p-banner', text: '읽지 못한 회의가 있어 사용처가 정확하지 않을 수 있습니다.' });
    }
  }

  private paintList(): void {
    const el = this.listEl;
    if (!el) return;
    el.empty();
    if (this.people.length === 0) {
      emptyState(el, '아직 사람 목록이 없습니다.', '화자 이름을 지정하면 인물 노트가 만들어집니다.');
      return;
    }
    const rows = filterPeople(this.people, this.query);
    if (rows.length === 0) {
      el.createDiv({ cls: 'r2p-hint', text: '찾는 이름이 없습니다.' });
      return;
    }
    for (const p of rows) {
      const row = el.createEl('button', { cls: 'r2p-glossary-row r2p-people-row', attr: { type: 'button' } });
      const head = row.createSpan({ cls: 'r2p-people-head' });
      head.createSpan({ cls: 'r2p-glossary-term', text: p.name });
      if (p.stub) pill(head, '빈 노트', 'muted');
      row.createSpan({ cls: 'r2p-hint', text: usageText(this.scan !== null ? undefined : (this.usage.get(personKey(p.name)) ?? null)) });
      row.addEventListener('click', (e) => this.showMenu(e, p));
    }
  }

  private showMenu(e: MouseEvent, p: PersonNote): void {
    const m = new Menu();
    m.addItem((i) => i.setTitle('이름 바꾸기…').setIcon('pencil').onClick(() => this.rename(p)));
    m.addItem((i) => i.setTitle('목록에서 지우기').setIcon('trash-2').onClick(() => void this.remove(p)));
    m.addItem((i) => i.setTitle('노트 열기').setIcon('file-text').onClick(() => this.ctx.host.actions.openNoteFile(p.path)));
    m.showAtMouseEvent(e);
  }

  private busy(): boolean {
    if (this.ctx.host.runner.writesVault()) {
      new Notice(BUSY);
      return true;
    }
    return false;
  }

  private rename(p: PersonNote): void {
    openPersonRename(this.ctx.host, {
      from: p.name,
      others: this.people.map((x) => x.name).filter((n) => n !== p.name),
      onDone: () => {
        this.ctx.host.index.invalidateAll();
        void this.load();
      },
    });
  }

  private async remove(p: PersonNote): Promise<void> {
    if (this.busy()) return;
    const host = this.ctx.host;
    let usage = this.usage.get(personKey(p.name)) ?? null;
    if (usage === null || this.scan !== null) {
      try {
        usage = (await findPeopleUsage(host.buildDeps(), [p.name])).get(personKey(p.name)) ?? null;
      } catch (e) {
        noticeError('사용처를 확인하지 못했습니다', e);
        return;
      }
    }
    if (usage && usage.meetings.some((m) => m.speaker > 0 || m.attendee)) {
      const rename = await confirmModal(host.app, {
        title: '지울 수 없습니다',
        body: deleteBlockedBody(p.name, usage),
        ok: '이름 바꾸기…',
        cancel: '닫기',
      });
      if (rename) this.rename(p);
      return;
    }
    const ok = await confirmModal(host.app, {
      title: '목록에서 지우기',
      body: deleteConfirmBody(p.name, p.stub, usage),
      ok: '지우기',
      cancel: '취소',
      danger: true,
    });
    if (!ok || this.busy()) return;
    try {
      const r = await deletePerson(host.buildDeps(), p.name, { allowTouched: !p.stub });
      if (r.status === 'trashed') new Notice(`‘${p.name}’을(를) 목록에서 지웠습니다(휴지통).`);
      else if (r.status === 'in-use') new Notice(`‘${p.name}’은(는) 회의에서 쓰이고 있어 지우지 않았습니다.`);
      else if (r.status === 'touched') new Notice(`‘${p.name}’ 노트가 바뀌어 지우지 않았습니다.`);
      else if (r.status === 'unsupported') new Notice('휴지통을 쓸 수 없어 지우지 못했습니다.');
      else new Notice(`‘${p.name}’ 노트를 찾지 못했습니다.`);
    } catch (e) {
      noticeError('지우지 못했습니다', e);
    }
    host.index.invalidateAll();
    await this.load();
  }

  private async cleanup(unused: PersonNote[]): Promise<void> {
    if (this.busy()) return;
    const host = this.ctx.host;
    const shown = unused.slice(0, 5).map((p) => p.name).join(', ') + (unused.length > 5 ? ` 외 ${unused.length - 5}개` : '');
    const ok = await confirmModal(host.app, {
      title: '빈 인물 노트 정리',
      body: `빈 인물 노트 ${unused.length}개(${shown})를 휴지통으로 옮깁니다. 어느 회의에서도 쓰지 않는 이름입니다.`,
      ok: '정리',
      cancel: '취소',
      danger: true,
    });
    if (!ok || this.busy()) return;
    try {
      const r = await trashUnusedStubs(host.buildDeps());
      new Notice(r.trashed.length > 0 ? `빈 인물 노트 ${r.trashed.length}개를 정리했습니다.` : (r.warnings[0] ?? '정리할 노트가 없습니다.'));
    } catch (e) {
      noticeError('정리하지 못했습니다', e);
    }
    host.index.invalidateAll();
    await this.load();
  }
}
