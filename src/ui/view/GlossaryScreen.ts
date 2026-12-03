import { Menu, Notice } from 'obsidian';
import { cleanGlossaryConflicts, loadGlossary } from '../../app/glossary';
import { recordingVault } from '../../app/undo';
import { rulesFromGlossary } from '../../glossary/match';
import type { GlossaryRead } from '../../glossary/store';
import { normalizeRoot, vaultPaths } from '../../vault';
import { filterEntries, groupEntries } from '../logic/glossaryView';
import { noticeError, offerUndo } from '../util';
import { openBackfill } from './BackfillModal';
import { openAssistant } from './AssistantModal';
import { emptyState, iconButton, textButton } from './dom';
import { openGlossaryEntry } from './GlossaryEntryModal';
import type { Screen, ScreenContext } from './types';

const RELOAD_DEBOUNCE_MS = 500;

/** 용어집: the remembered corrections, grouped by category, with search, add / edit / delete and the backfill entry. */
export class GlossaryScreen implements Screen {
  private read: GlossaryRead | null = null;
  private query = '';
  private bodyEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private disposed = false;
  private seq = 0;
  private timer: number | null = null;

  constructor(private readonly ctx: ScreenContext) {}

  async render(): Promise<void> {
    const { ctx } = this;
    const root = ctx.root;
    root.empty();
    const header = root.createDiv({ cls: 'r2p-header r2p-mhead' });
    const top = header.createDiv({ cls: 'r2p-topbar' });
    iconButton(top, 'arrow-left', '목록으로', () => ctx.up());
    top.createSpan({ cls: 'r2p-topbar-title is-visible', text: '용어집' });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    textButton(actions, '용어 추가', () => this.addEntry(), { icon: 'plus' });
    iconButton(actions, 'wand-2', '말로 고치기', () => openAssistant(ctx.host, { meetingPath: null, onChanged: () => void this.load() }));
    textButton(actions, '노트 열기', () => this.openNote(), { icon: 'file-text', cls: 'r2p-open-note' });
    iconButton(actions, 'more-vertical', '더 보기', (e) => this.showMore(e));

    this.bodyEl = root.createDiv({ cls: 'r2p-body r2p-glossary' });
    this.bannerEl = this.bodyEl.createDiv({ cls: 'r2p-glossary-banners' });
    const search = this.bodyEl.createEl('input', {
      type: 'search',
      cls: 'r2p-search',
      attr: { placeholder: '용어 찾기', enterkeyhint: 'search', 'aria-label': '용어 찾기' },
    });
    search.addEventListener('input', () => {
      this.query = search.value;
      this.paintList();
    });
    this.listEl = this.bodyEl.createDiv({ cls: 'r2p-glossary-list' });
    await this.load();
  }

  onFilesChanged(changed: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void {
    const path = this.path();
    if (!changed.has(path) && !deleted.has(path) && ![...renamed.keys(), ...renamed.values()].includes(path)) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.load();
    }, RELOAD_DEBOUNCE_MS);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private path(): string {
    return vaultPaths(normalizeRoot(this.ctx.host.settings.rootFolder)).glossary;
  }

  private async load(): Promise<void> {
    const seq = ++this.seq;
    try {
      const r = await loadGlossary(this.ctx.host.buildDeps());
      if (this.disposed || seq !== this.seq) return;
      this.read = r;
    } catch (e) {
      if (!this.disposed) noticeError('용어집을 읽지 못했습니다', e);
      return;
    }
    this.paintBanners();
    this.paintList();
  }

  private paintBanners(): void {
    const el = this.bannerEl;
    const p = this.read?.parsed;
    if (!el || !p) return;
    el.empty();
    const banner = (text: string): void => {
      el.createDiv({ cls: 'r2p-banner', text });
    };
    if (p.conflictMarkers) banner('용어집 노트에 동기화 충돌 표시(<<<<<<< 등)가 있습니다. 내용은 모두 읽었습니다.');
    if (p.duplicateLines > 0) banner(`같은 용어가 ${p.duplicateLines}줄 더 있어 하나로 합쳐 보여 줍니다.`);
    for (const w of p.warnings) banner(w);
  }

  private paintList(): void {
    const el = this.listEl;
    const p = this.read?.parsed;
    if (!el || !p) return;
    el.empty();
    if (p.entries.length === 0) {
      emptyState(el, '아직 기억한 용어가 없습니다.', '전사 화면에서 잘못 적힌 단어를 고칠 때 ‘용어집에 기억’을 고르면 여기에 쌓입니다.');
      return;
    }
    const groups = groupEntries(filterEntries(p, this.query));
    if (groups.length === 0) {
      el.createDiv({ cls: 'r2p-hint', text: '찾는 용어가 없습니다.' });
      return;
    }
    for (const g of groups) {
      el.createDiv({ cls: 'r2p-section-title', text: g.category ?? '분류 없음' });
      for (const e of g.entries) {
        const row = el.createEl('button', { cls: 'r2p-glossary-row', attr: { type: 'button' } });
        row.createSpan({ cls: 'r2p-glossary-term', text: e.term });
        if (e.variants.length > 0) row.createSpan({ cls: 'r2p-hint', text: `틀린 표기: ${e.variants.join(', ')}` });
        if (e.note) row.createSpan({ cls: 'r2p-hint', text: e.note });
        row.addEventListener('click', () => openGlossaryEntry(this.ctx.host, e, () => void this.load()));
      }
    }
  }

  private addEntry(): void {
    openGlossaryEntry(this.ctx.host, null, () => void this.load());
  }

  private openNote(): void {
    if (this.read?.text == null) {
      new Notice('아직 용어집 노트가 없습니다. 용어를 추가하면 만들어집니다.');
      return;
    }
    this.ctx.host.actions.openNoteFile(this.path());
  }

  private showMore(e: MouseEvent): void {
    const m = new Menu();
    m.addItem((i) =>
      i.setTitle('기존 회의에 모두 적용').setIcon('history').onClick(() => {
        const rules = this.read ? rulesFromGlossary(this.read.parsed) : [];
        if (rules.length === 0) new Notice('적용할 틀린 표기가 없습니다.');
        else openBackfill(this.ctx.host, rules);
      }),
    );
    if (this.read?.parsed.conflictMarkers) {
      m.addItem((i) => i.setTitle('충돌 표시 정리').setIcon('eraser').onClick(() => void this.cleanConflicts()));
    }
    m.addItem((i) => i.setTitle('새로고침').setIcon('refresh-cw').onClick(() => void this.load()));
    m.showAtMouseEvent(e);
  }

  private async cleanConflicts(): Promise<void> {
    const host = this.ctx.host;
    const rec = recordingVault(host.buildDeps().vault);
    try {
      await cleanGlossaryConflicts({ ...host.buildDeps(), vault: rec.vault });
      offerUndo(host, rec.take('용어집', Date.now()), '충돌 표시를 정리했습니다.');
      await this.load();
    } catch (e) {
      noticeError('충돌 표시를 정리하지 못했습니다', e);
    }
  }
}
