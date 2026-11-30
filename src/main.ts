import { Plugin, TFile } from 'obsidian';
import { listSpeakers, loadMeeting, type AppDeps } from './app';
import { createLlmClient, listModels } from './gateway';
import { JobStore } from './jobs/store';
import { obsidianHttpClient } from './platform/http';
import { adapterJobIO } from './platform/jobio';
import { getSecretStore, loadApiKeys, storeApiKeys } from './platform/secret';
import { obsidianVaultAdapter } from './platform/vault';
import { R2PSettingTab, TestConnection } from './settings';
import { DEFAULT_SETTINGS, R2PSettings } from './types';
import { SPEAKER_LABEL_RE } from './vault';
import { R2PActions } from './ui/actions';
import { MeetingHeaderActions } from './ui/headerAction';
import { HubModal } from './ui/HubModal';
import { keysReady, type HubContext } from './ui/logic/hubActions';
import { meetingPathFor } from './ui/logic/meetingPath';

export default class R2PPlugin extends Plugin {
  settings: R2PSettings = structuredClone(DEFAULT_SETTINGS);
  actions!: R2PActions;
  private headerActions: MeetingHeaderActions | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    const testConnection: TestConnection = (cfg) => listModels(obsidianHttpClient(), cfg);
    this.addSettingTab(new R2PSettingTab(this.app, this, testConnection));
    this.actions = new R2PActions(this);
    this.actions.openHubImpl = () =>
      new HubModal(
        this.app,
        this.actions,
        () => this.buildHubContext(),
        (path) => this.countUnnamedSpeakers(path),
      ).open();
    this.registerCommands();
    this.registerEntryPoints();

    // Housekeeping must never block start-up.
    this.app.workspace.onLayoutReady(() => {
      void this.buildDeps().jobs.cleanup().catch(() => undefined);
      this.headerActions = new MeetingHeaderActions(
        this,
        (p) => meetingPathFor(p, this.settings.rootFolder) !== null,
        () => this.actions.openHub(),
      );
      this.headerActions.register();
    });
  }

  onunload(): void {
    this.headerActions?.removeAll();
  }

  private async buildHubContext(): Promise<HubContext> {
    const file = this.app.workspace.getActiveFile();
    const path = file ? meetingPathFor(file.path, this.settings.rootFolder) : null;
    let meeting: HubContext['meeting'] = null;
    if (path) {
      const note = this.app.vault.getAbstractFileByPath(path);
      const fm = note instanceof TFile ? this.app.metadataCache.getFileCache(note)?.frontmatter : undefined;
      const title = typeof fm?.title === 'string' && fm.title.trim() !== '' ? fm.title : note instanceof TFile ? note.basename : path;
      meeting = { path, title, hasTranscript: !!fm?.transcript, unnamedSpeakers: null };
    }
    return { keys: keysReady(this.settings), meeting, running: null, unfinished: [], pendingRoundTrip: null };
  }

  private async countUnnamedSpeakers(path: string): Promise<number> {
    const { transcript } = await loadMeeting(this.buildDeps(), path);
    return transcript ? listSpeakers(transcript).filter((s) => SPEAKER_LABEL_RE.test(s.label)).length : 0;
  }

  private registerEntryPoints(): void {
    this.addRibbonIcon('mic', 'R2P 회의 메뉴', () => this.actions.openHub());

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile)) return;
        const path = meetingPathFor(file.path, this.settings.rootFolder);
        if (!path) return;
        menu.addItem((i) => i.setTitle('GPT에 보내기').setIcon('send').setSection('action').onClick(() => this.actions.gptSend(path)));
        menu.addItem((i) =>
          i.setTitle('GPT 답변 붙여넣기').setIcon('clipboard-paste').setSection('action').onClick(() => this.actions.gptPaste(path)),
        );
        menu.addItem((i) => i.setTitle('화자 이름 지정').setIcon('users').setSection('action').onClick(() => this.actions.nameSpeakers(path)));
      }),
    );

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, info) => {
        const f = info.file;
        const path = f ? meetingPathFor(f.path, this.settings.rootFolder) : null;
        if (!path) return;
        menu.addItem((i) => i.setTitle('R2P 회의 메뉴').setIcon('mic').onClick(() => this.actions.openHub()));
        menu.addItem((i) => i.setTitle('GPT 답변 붙여넣기').setIcon('clipboard-paste').onClick(() => this.actions.gptPaste(path)));
      }),
    );
  }

  /** Built per command so changed settings take effect immediately. Two LLM clients only when the endpoints differ. */
  buildDeps(): AppDeps {
    const s = this.settings;
    const http = obsidianHttpClient();
    const llm = createLlmClient(http, { baseUrl: s.llm.baseUrl, apiKey: s.llm.apiKey });
    const same = s.llm.baseUrl === s.transcribe.baseUrl && s.llm.apiKey === s.transcribe.apiKey;
    const transcribeLlm = same ? llm : createLlmClient(http, { baseUrl: s.transcribe.baseUrl, apiKey: s.transcribe.apiKey });
    const pluginDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return {
      vault: obsidianVaultAdapter(this.app),
      llm,
      transcribeLlm,
      jobs: new JobStore(adapterJobIO(this.app.vault.adapter), pluginDir),
      settings: s,
      now: () => new Date(),
      persistSettings: () => this.saveSettings(),
    };
  }

  private registerCommands(): void {
    const a = this.actions;
    const onMeeting = (fn: (path: string) => void | Promise<void>) => (): void => {
      const path = a.requireMeeting();
      if (path) void fn(path);
    };

    this.addCommand({ id: 'r2p-open-hub', name: 'R2P 메뉴 열기', callback: () => a.openHub() });
    this.addCommand({ id: 'r2p-process-recording', name: '녹음 처리', callback: () => a.processRecording() });
    this.addCommand({ id: 'r2p-paste-transcript', name: '전사문 붙여넣어 정리', callback: () => a.pasteTranscript() });
    this.addCommand({ id: 'r2p-copy-summary', name: '정리본 복사', callback: onMeeting((p) => a.copy({ kind: 'summary' }, p)) });
    this.addCommand({ id: 'r2p-copy-transcript', name: '전사 전문 복사', callback: onMeeting((p) => a.copy({ kind: 'transcript' }, p)) });
    this.addCommand({
      id: 'r2p-copy-summary-context',
      name: '정리본 + 맥락 복사',
      callback: onMeeting((p) => a.copy({ kind: 'summary+context' }, p)),
    });
    this.addCommand({ id: 'r2p-copy-transcript-part', name: '전사 일부 복사', callback: onMeeting((p) => a.copyPart(p)) });
    this.addCommand({ id: 'r2p-paste-gpt-answer', name: 'GPT 답변 붙여넣기', callback: onMeeting((p) => a.gptPaste(p)) });
    this.addCommand({ id: 'r2p-ask-about-meeting', name: '회의에 대해 질문하기', callback: onMeeting((p) => a.ask(p)) });
    this.addCommand({ id: 'r2p-assign-speakers', name: '화자 이름 지정', callback: onMeeting((p) => a.nameSpeakers(p)) });
    this.addCommand({ id: 'r2p-setup', name: 'R2P 초기 설정', callback: () => void a.setup() });
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<R2PSettings> | null;
    const merged: R2PSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...saved,
      transcribe: { ...DEFAULT_SETTINGS.transcribe, ...saved?.transcribe },
      llm: { ...DEFAULT_SETTINGS.llm, ...saved?.llm },
      glossary: Array.isArray(saved?.glossary) ? saved.glossary.map(String) : [],
    };
    this.settings = loadApiKeys(getSecretStore(this.app), merged);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(storeApiKeys(getSecretStore(this.app), this.settings));
  }
}
