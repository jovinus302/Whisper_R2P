import { Modal, Notice, setIcon, type App } from 'obsidian';
import { CLIPBOARD_KIND_LABELS } from '../vault';
import type { R2PActions } from './actions';
import { hubActions, type HubAction, type HubContext, type HubSection } from './logic/hubActions';

const SECTION_ORDER: HubSection[] = ['now', 'meeting', 'new', 'setup'];

/** Hub: the actions that make sense for the open note and the current state, as large touch tiles. */
export class HubModal extends Modal {
  private ctx: HubContext | null = null;

  constructor(
    app: App,
    private readonly actions: R2PActions,
    private readonly getContext: () => Promise<HubContext>,
    /** Optional: number of speakers that still have a placeholder label (updates the badge only). */
    private readonly countUnnamedSpeakers?: (meetingPath: string) => Promise<number>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('R2P');
    this.contentEl.createDiv({ cls: 'r2p-hint', text: '불러오는 중…' });
    void this.getContext().then(
      (ctx) => {
        this.ctx = ctx;
        this.render(hubActions(ctx), ctx);
        void this.loadSpeakerBadge(ctx);
      },
      () => {
        this.contentEl.empty();
        this.contentEl.createDiv({ cls: 'r2p-error', text: '메뉴를 불러오지 못했습니다. 닫았다가 다시 열어 주세요.' });
      },
    );
  }

  private async loadSpeakerBadge(ctx: HubContext): Promise<void> {
    const m = ctx.meeting;
    if (!m || !m.hasTranscript || !this.countUnnamedSpeakers) return;
    try {
      const n = await this.countUnnamedSpeakers(m.path);
      if (n <= 0) return;
      const tile = this.contentEl.querySelector('[data-r2p-action="name-speakers"]');
      if (tile && !tile.querySelector('.r2p-badge')) tile.createSpan({ cls: 'r2p-badge', text: `이름 없는 화자 ${n}명` });
    } catch {
      // badge only
    }
  }

  private render(list: HubAction[], ctx: HubContext): void {
    const { contentEl } = this;
    contentEl.empty();
    for (const section of SECTION_ORDER) {
      const items = list.filter((a) => a.section === section);
      if (items.length === 0) continue;
      const box = contentEl.createDiv({ cls: 'r2p-hub-section' });
      const title =
        section === 'now' ? '지금 할 일' : section === 'meeting' ? `이 회의 — ${ctx.meeting?.title ?? ''}` : section === 'new' ? '새 회의' : '설정';
      box.createDiv({ cls: 'r2p-hub-title', text: title });
      const tiles = box.createDiv({ cls: 'r2p-tiles' });
      for (const a of items) {
        const tile = tiles.createEl('button', { cls: 'r2p-tile', attr: { 'data-r2p-action': a.id } });
        if (a.primary) tile.addClass('is-primary');
        if (!a.enabled) {
          tile.addClass('is-disabled');
          tile.setAttr('aria-disabled', 'true');
        }
        setIcon(tile.createSpan({ cls: 'r2p-tile-icon' }), a.icon);
        tile.createSpan({ cls: 'r2p-tile-label', text: a.label });
        tile.createSpan({ cls: 'r2p-tile-desc', text: !a.enabled && a.disabledReason ? a.disabledReason : a.desc });
        if (a.badge) tile.createSpan({ cls: 'r2p-badge', text: a.badge });
        tile.addEventListener('click', () => {
          if (!a.enabled) {
            new Notice(a.disabledReason ?? '지금은 사용할 수 없습니다.');
            return;
          }
          this.run(a);
        });
      }
    }
    if (ctx.meeting === null) {
      contentEl.createDiv({ cls: 'r2p-empty', text: '회의 노트를 열면 GPT 보내기·답변 붙여넣기·화자 이름 지정을 여기서 할 수 있습니다.' });
    }
  }

  private run(a: HubAction): void {
    this.close();
    const path = this.ctx?.meeting?.path ?? null;
    switch (a.id) {
      case 'open-view':
        this.actions.openView();
        return;
      case 'open-settings':
        this.actions.openSettings();
        return;
      case 'process-recording':
        this.actions.processRecording();
        return;
      case 'paste-transcript':
        this.actions.pasteTranscript();
        return;
      case 'import-minutes':
        this.actions.importMinutes();
        return;
      case 'gpt-send':
        if (path) this.actions.gptSend(path);
        return;
      case 'gpt-paste':
        if (path) this.actions.gptPaste(path);
        return;
      case 'ask':
        if (path) this.actions.ask(path);
        return;
      case 'name-speakers':
        if (path) this.actions.nameSpeakers(path);
        return;
      case 'copy-part':
        if (path) this.actions.copyPart(path);
        return;
      case 'show-progress':
        this.actions.openView();
        return;
      default:
        return; // resume-job: the home screen of the R2P view lists unfinished jobs
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** What to copy for GPT: four tiles. */
export class CopyChooserModal extends Modal {
  constructor(
    app: App,
    private readonly actions: R2PActions,
    private readonly meetingPath: string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('GPT에 보내기');
    this.contentEl.createDiv({ cls: 'r2p-hint', text: '복사할 내용을 고르면 클립보드에 복사됩니다. ChatGPT에 붙여넣어 물어보세요.' });
    const tiles = this.contentEl.createDiv({ cls: 'r2p-tiles' });
    const items: { label: string; icon: string; run: () => void }[] = [
      { label: CLIPBOARD_KIND_LABELS.summary, icon: 'file-text', run: () => void this.actions.copy({ kind: 'summary' }, this.meetingPath) },
      {
        label: CLIPBOARD_KIND_LABELS['summary+context'],
        icon: 'files',
        run: () => void this.actions.copy({ kind: 'summary+context' }, this.meetingPath),
      },
      { label: CLIPBOARD_KIND_LABELS.transcript, icon: 'scroll-text', run: () => void this.actions.copy({ kind: 'transcript' }, this.meetingPath) },
      { label: '전사 일부…', icon: 'scissors', run: () => this.actions.copyPart(this.meetingPath) },
    ];
    for (const it of items) {
      const tile = tiles.createEl('button', { cls: 'r2p-tile' });
      setIcon(tile.createSpan({ cls: 'r2p-tile-icon' }), it.icon);
      tile.createSpan({ cls: 'r2p-tile-label', text: it.label });
      tile.addEventListener('click', () => {
        this.close();
        it.run();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
