import { Platform, Plugin, TFile, type WorkspaceLeaf } from 'obsidian';
import { runVoiceBench, type BenchOptions } from './voice/devBench';
import { VoiceHost } from './voice/host';
import { listSpeakers, loadMeeting, migrateMyProjects, type AppDeps } from './app';
import { createLlmClient, listModels } from './gateway';
import { OutageController } from './gateway/outage';
import { documentVisibility } from './gateway/visibility';
import { JobStore } from './jobs/store';
import { obsidianHttpClient } from './platform/http';
import { AudioCache } from './jobs/audioCache';
import { clonePlain } from './platform/clone';
import { adapterAudioIO, adapterJobIO } from './platform/jobio';
import { getSecretStore, loadApiKeys, storeApiKeys } from './platform/secret';
import { obsidianVaultAdapter } from './platform/vault';
import { R2PSettingTab, TestConnection } from './settings';
import { migrateSettings, reviewIntelFrom } from './settingsMigration';
import { DEFAULT_SETTINGS, R2PSettings } from './types';
import { SPEAKER_LABEL_RE } from './vault';
import { R2PActions } from './ui/actions';
import { MeetingHeaderActions } from './ui/headerAction';
import { installBottomInset } from './ui/bottomInset';
import { confirmModal } from './ui/ConfirmModal';
import { LOCAL_KEYS, loadLocal, loadViewPrefs, saveLocal } from './ui/localState';
import { keptAudioFingerprints, listUnfinishedJobs, relativeTime } from './ui/logic/jobs';
import { etaText, statusText } from './ui/logic/runView';
import { RunController } from './ui/RunController';
import { noticeWithAction } from './ui/util';
import { HubModal } from './ui/HubModal';
import { applyAssistantActions, proposeAssistantActions } from './assistant';
import { AssistantStore } from './ui/logic/assistantStore';
import { FlowStore, realFlowOps } from './ui/logic/flowStore';
import { QA_LOG_FILE, QaSplitLog, type QaLogEvent, type QaLogSummary } from './app/qaSplitLog';
import { UndoStore } from './ui/logic/undoStore';
import { SummaryRedoScheduler } from './ui/SummaryRedoScheduler';
import { keysReady, type HubContext } from './ui/logic/hubActions';
import { meetingPathFor } from './ui/logic/meetingPath';
import { HOME, type Route } from './ui/logic/route';
import { VIEW_TYPE_R2P } from './ui/view/constants';
import { MeetingIndex } from './ui/view/MeetingIndex';
import { pickPreReviewProject } from './ui/view/preReviewRun';
import { R2PView } from './ui/view/R2PView';
import type { ViewHost } from './ui/view/types';

export default class R2PPlugin extends Plugin implements ViewHost {
  settings: R2PSettings = clonePlain(DEFAULT_SETTINGS);
  actions!: R2PActions;
  index!: MeetingIndex;
  flows!: FlowStore;
  assistant!: AssistantStore;
  undo = new UndoStore();
  /** Hidden local log of split-suggestion outcomes and manual block edits (diagnostics: qaSplitLogSummary / qaSplitLogRead). */
  qaLog!: QaSplitLog;
  redo!: SummaryRedoScheduler;
  runner!: RunController;
  voiceHost!: VoiceHost;
  private headerActions: MeetingHeaderActions | null = null;
  private bottomInsetOff: (() => void) | null = null;
  private readonly visibility = documentVisibility();
  /** Waits out an unavailable server during a run (shared by every client built for it). */
  private readonly outage = new OutageController({
    totalMs: () => {
      const m = this.settings.outageRetryMinutes;
      return typeof m === 'number' && Number.isFinite(m) && m > 0 ? Math.round(m * 60_000) : 0;
    },
    visibility: this.visibility,
    isCancelled: () => this.runner?.isCancelling() === true,
  });

  async onload(): Promise<void> {
    await this.loadSettings();

    this.voiceHost = new VoiceHost(
      this.app,
      this.pluginDir,
      () => this.settings,
      () => this.saveSettings(),
      (mb) =>
        confirmModal(this.app, {
          title: '목소리 모델을 내려받을까요?',
          body: `녹음 속 목소리로 화자를 맞추려면 모델 파일(약 ${mb}MB)이 이 기기에 한 번 필요합니다. GitHub 릴리스에서 내려받아 플러그인 폴더에 저장하고, 이후에는 내려받지 않습니다. 목소리 분석은 이 기기 안에서만 하며 녹음이나 목소리 정보는 어디로도 보내거나 저장하지 않습니다. 내려받지 않으면 전사 결과의 화자 표시를 그대로 씁니다.`,
          ok: '내려받기',
          cancel: '이번엔 건너뛰기',
        }),
    );
    const testConnection: TestConnection = (cfg) => listModels(obsidianHttpClient(), cfg);
    this.addSettingTab(new R2PSettingTab(this.app, this, testConnection));
    this.actions = new R2PActions(this);
    this.index = new MeetingIndex(this.app, () => this.settings.rootFolder);
    this.index.attach(this);
    this.runner = new RunController(this.app, () => this.buildDeps(), {
      confirmPlanMismatch: async () =>
        (await confirmModal(this.app, {
          title: '구간 설정이 바뀌었습니다',
          body: '이전 작업과 구간 나누기 설정이 달라 처음부터 다시 전사해야 합니다. 이미 끝난 구간은 버려집니다. 계속할까요?',
          ok: '처음부터 다시',
          cancel: '그만두기',
        }))
          ? 'restart'
          : 'abort',
      openView: () => void this.openView(),
      openMeeting: (path) => void this.openView({ screen: 'meeting', path, tab: 'summary' }),
      viewIsOpen: () => this.app.workspace.getLeavesOfType(VIEW_TYPE_R2P).length > 0,
    }, this.outage);
    this.flows = new FlowStore(realFlowOps(() => this.buildDeps()));
    this.redo = new SummaryRedoScheduler(this);
    this.qaLog = new QaSplitLog(adapterJobIO(this.app.vault.adapter), `${this.pluginDir}/${QA_LOG_FILE}`, this.manifest.version);
    this.assistant = new AssistantStore({
      propose: (o) => proposeAssistantActions(this.buildDeps(), o),
      apply: (p, ids) => applyAssistantActions(this.buildDeps(), p, ids),
      now: () => Date.now(),
    });
    this.registerView(VIEW_TYPE_R2P, (leaf) => new R2PView(leaf, this));
    this.actions.openViewImpl = (r) => void this.openView(r);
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
      void this.housekeeping();
      this.headerActions = new MeetingHeaderActions(
        this,
        (p) => meetingPathFor(p, this.settings.rootFolder) !== null,
        (p) => {
          const m = meetingPathFor(p, this.settings.rootFolder);
          if (m) void this.openView({ screen: 'meeting', path: m, tab: 'summary' });
        },
      );
      this.headerActions.register();
      this.bottomInsetOff = installBottomInset(document, window);
      void this.onStartup();
    });
  }

  /** Drops stale job files, then temporary audio copies that no unfinished job needs. Best effort. */
  private async housekeeping(): Promise<void> {
    try {
      // "my projects" used to be device-local; move it into the shared vault note once (no-op afterwards)
      await migrateMyProjects(this.buildDeps());
    } catch {
      /* retried on the next start */
    }
    try {
      const deps = this.buildDeps();
      await deps.jobs.cleanup();
      const keep = await keptAudioFingerprints(adapterJobIO(this.app.vault.adapter), this.pluginDir);
      if (keep !== null) await deps.audioCache?.sweep(keep, () => this.runner.isBusy());
    } catch {
      /* never block start-up */
    }
  }

  onunload(): void {
    this.bottomInsetOff?.();
    this.runner?.dispose();
    this.redo?.dispose();
    this.headerActions?.removeAll();
    // R2P view leaves are deliberately not detached: Obsidian restores them with the layout.
  }

  /** Start-up: open the view when this device wants it, and point at unfinished recording jobs. */
  private async onStartup(): Promise<void> {
    try {
      if (loadViewPrefs(this.app).openOnStart) {
        const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_R2P)[0];
        if (!existing) await this.openView();
        else if (Platform.isMobile) await this.openView();
      }
    } catch {
      // never block start-up
    }
    try {
      const week = 7 * 24 * 3600 * 1000;
      const now = Date.now();
      const notified = loadLocal<Record<string, number>>(this.app, LOCAL_KEYS.jobNotified, {}) ?? {};
      const open = (await listUnfinishedJobs(adapterJobIO(this.app.vault.adapter), this.pluginDir)).filter((j) => now - j.updatedAt < week);
      const fresh = [];
      for (const j of open) {
        if (now - (notified[j.fingerprint] ?? 0) < 24 * 3600 * 1000) continue;
        fresh.push(j);
      }
      if (fresh.length === 0) return;
      const first = fresh[0];
      noticeWithAction(
        `R2P: 끝나지 않은 녹음 처리 ${fresh.length}건이 있습니다 (${first.fileName}, ${first.done}/${first.total}개 구간 완료${first.serverStop ? ' · 서버 오류로 멈춤' : ''} · ${relativeTime(first.updatedAt, now)}).`,
        '이어서 하기',
        () => void this.openView(),
        15000,
      );
      for (const j of fresh) notified[j.fingerprint] = now;
      saveLocal(this.app, LOCAL_KEYS.jobNotified, notified);
    } catch {
      // best effort
    }
  }

  /** Opens (or reveals) the one R2P meetings tab, optionally at a route. */
  async openView(route?: Route): Promise<void> {
    const ws = this.app.workspace;
    let leaf: WorkspaceLeaf | null = ws.getLeavesOfType(VIEW_TYPE_R2P)[0] ?? null;
    const fresh = leaf === null;
    if (!leaf) leaf = ws.getLeaf('tab');
    if (fresh || route) await leaf.setViewState({ type: VIEW_TYPE_R2P, active: true, state: { v: 1, route: route ?? HOME } });
    const l = leaf as WorkspaceLeaf & { loadIfDeferred?: () => Promise<void> };
    if (typeof l.loadIfDeferred === 'function') await l.loadIfDeferred();
    await Promise.resolve(ws.revealLeaf(leaf));
  }

  /** Diagnostics (dev console): counts and precision per class / rule / confidence, manual-edit coverage. */
  qaSplitLogSummary(): Promise<QaLogSummary> {
    return this.qaLog.summarize();
  }
  qaSplitLogRead(): Promise<QaLogEvent[]> {
    return this.qaLog.read();
  }
  qaSplitLogReset(): Promise<void> {
    return this.qaLog.reset();
  }

  get pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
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
    const snap = this.runner.isBusy() ? this.runner.snapshot() : null;
    const running = snap ? { statusText: statusText(snap), etaText: etaText(snap) } : null;
    return { keys: keysReady(this.settings), meeting, running, unfinished: [], pendingRoundTrip: null };
  }

  private async countUnnamedSpeakers(path: string): Promise<number> {
    const { transcript } = await loadMeeting(this.buildDeps(), path);
    return transcript ? listSpeakers(transcript).filter((s) => SPEAKER_LABEL_RE.test(s.label)).length : 0;
  }

  private registerEntryPoints(): void {
    this.addRibbonIcon('mic', 'R2P 회의', () => void this.openView());

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile)) return;
        const path = meetingPathFor(file.path, this.settings.rootFolder);
        if (!path) return;
        menu.addItem((i) =>
          i
            .setTitle('R2P 화면에서 보기')
            .setIcon('layout-list')
            .setSection('action')
            .onClick(() => void this.openView({ screen: 'meeting', path, tab: 'summary' })),
        );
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
    const gw = {
      visibility: this.visibility,
      isCancelled: () => this.runner?.isCancelling() === true,
      onBackgroundWait: (w: boolean) => this.runner?.setBackgroundWait(w),
      outage: this.outage,
    };
    const llm = createLlmClient(http, { baseUrl: s.llm.baseUrl, apiKey: s.llm.apiKey }, gw);
    const same = s.llm.baseUrl === s.transcribe.baseUrl && s.llm.apiKey === s.transcribe.apiKey;
    const transcribeLlm = same ? llm : createLlmClient(http, { baseUrl: s.transcribe.baseUrl, apiKey: s.transcribe.apiKey }, gw);
    const pluginDir = this.pluginDir;
    return {
      vault: obsidianVaultAdapter(this.app),
      llm,
      transcribeLlm,
      jobs: new JobStore(adapterJobIO(this.app.vault.adapter), pluginDir),
      audioCache: new AudioCache(adapterAudioIO(this.app.vault.adapter), pluginDir),
      settings: s,
      voice: this.voiceHost.deps(),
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
    this.addCommand({ id: 'r2p-open-view', name: '회의 화면 열기', callback: () => void this.openView() });
    this.addCommand({
      id: 'r2p-show-meeting-in-view',
      name: '이 회의를 R2P 화면에서 보기',
      checkCallback: (checking) => {
        const path = meetingPathFor(this.app.workspace.getActiveFile()?.path ?? '', this.settings.rootFolder);
        if (!path) return false;
        if (!checking) void this.openView({ screen: 'meeting', path, tab: 'summary' });
        return true;
      },
    });
    this.addCommand({ id: 'r2p-process-recording', name: '녹음 처리', callback: () => a.processRecording() });
    this.addCommand({ id: 'r2p-paste-transcript', name: '전사문 붙여넣어 정리', callback: () => a.pasteTranscript() });
    this.addCommand({ id: 'r2p-import-minutes', name: '회의록 가져오기', callback: () => a.importMinutes() });
    if (typeof __R2P_VOICE_BENCH__ !== 'undefined' && __R2P_VOICE_BENCH__) {
      // Stage B spike build only (R2P_VOICE_BENCH=1): benchmark of the voice runtime, driven over CDP or the command palette.
      const bench = (o: BenchOptions) => runVoiceBench(this.app, o);
      (this as unknown as { voiceBench: typeof bench }).voiceBench = bench;
      this.addCommand({ id: 'r2p-voice-bench', name: 'R2P (dev): 목소리 모델 성능 측정', callback: () => void bench({ audio: 'bench/synth60.m4a', dir: `${this.manifest.dir}/voice` }) });
    }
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
    this.addCommand({ id: 'r2p-open-review-radar', name: '리뷰 레이더 열기', callback: () => void this.openView({ screen: 'radar' }) });
    this.addCommand({ id: 'r2p-make-pre-review', name: '사전 리뷰 만들기', callback: () => void pickPreReviewProject(this) });
  }

  async loadSettings(): Promise<void> {
    const raw: unknown = await this.loadData();
    const saved = migrateSettings(raw);
    const migrated = saved !== null && (raw as { settingsVersion?: unknown } | null)?.settingsVersion !== saved.settingsVersion;
    const merged: R2PSettings = {
      ...clonePlain(DEFAULT_SETTINGS),
      ...saved,
      transcribe: { ...DEFAULT_SETTINGS.transcribe, ...saved?.transcribe },
      llm: { ...DEFAULT_SETTINGS.llm, ...saved?.llm },
      glossary: Array.isArray(saved?.glossary) ? saved.glossary.map(String) : [],
      reviewIntel: reviewIntelFrom(saved?.reviewIntel),
    };
    this.settings = loadApiKeys(getSecretStore(this.app), merged);
    if (migrated) await this.saveSettings();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(storeApiKeys(getSecretStore(this.app), this.settings));
    this.index?.invalidateAll(); // the root folder may have changed
  }
}
