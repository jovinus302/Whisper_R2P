import { Notice, Plugin } from 'obsidian';
import { copyForGpt, ensureScaffold, type AppDeps } from './app';
import { createLlmClient, listModels } from './gateway';
import { JobStore } from './jobs/store';
import { obsidianHttpClient } from './platform/http';
import { adapterJobIO } from './platform/jobio';
import { getSecretStore, loadApiKeys, storeApiKeys } from './platform/secret';
import { obsidianVaultAdapter } from './platform/vault';
import { R2PSettingTab, TestConnection } from './settings';
import { DEFAULT_SETTINGS, R2PSettings } from './types';
import { ProcessRecordingModal, PasteTranscriptModal } from './ui/ProcessModals';
import { AskModal, CopyPartModal, PasteAnswerModal, SpeakersModal } from './ui/ShareModals';
import { errorText, missingKey, requireMeeting, writeClipboard } from './ui/util';
import type { ClipboardKind } from './vault';

export default class R2PPlugin extends Plugin {
  settings: R2PSettings = structuredClone(DEFAULT_SETTINGS);

  async onload(): Promise<void> {
    await this.loadSettings();

    const testConnection: TestConnection = (cfg) => listModels(obsidianHttpClient(), cfg);
    this.addSettingTab(new R2PSettingTab(this.app, this, testConnection));
    this.registerCommands();

    // Housekeeping must never block start-up.
    this.app.workspace.onLayoutReady(() => {
      void this.buildDeps().jobs.cleanup().catch(() => undefined);
    });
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
    const getDeps = (): AppDeps => this.buildDeps();

    this.addCommand({
      id: 'r2p-process-recording',
      name: '녹음 처리',
      callback: () => {
        if (missingKey(this.settings, 'transcribe') || missingKey(this.settings, 'llm')) return;
        new ProcessRecordingModal(this.app, getDeps).open();
      },
    });
    this.addCommand({
      id: 'r2p-paste-transcript',
      name: '전사문 붙여넣어 정리',
      callback: () => {
        if (missingKey(this.settings, 'llm')) return;
        new PasteTranscriptModal(this.app, getDeps).open();
      },
    });

    const copyCommand = (id: string, name: string, kind: ClipboardKind, done: string): void => {
      this.addCommand({
        id,
        name,
        callback: async () => {
          const path = requireMeeting(this.app, this.settings);
          if (!path) return;
          try {
            const text = await copyForGpt(getDeps(), path, kind);
            const ok = await writeClipboard(text);
            new Notice(ok ? `${done} (${text.length.toLocaleString()}자)` : '클립보드에 복사하지 못했습니다.');
          } catch (e) {
            new Notice(`복사 실패: ${errorText(e)}`);
          }
        },
      });
    };
    copyCommand('r2p-copy-summary', '정리본 복사', { kind: 'summary' }, '정리본을 복사했습니다');
    copyCommand('r2p-copy-transcript', '전사 전문 복사', { kind: 'transcript' }, '전사 전문을 복사했습니다');
    copyCommand('r2p-copy-summary-context', '정리본 + 맥락 복사', { kind: 'summary+context' }, '정리본과 프로젝트 맥락을 복사했습니다');

    this.addCommand({
      id: 'r2p-copy-transcript-part',
      name: '전사 일부 복사',
      callback: () => {
        const path = requireMeeting(this.app, this.settings);
        if (path) new CopyPartModal(this.app, getDeps, path).open();
      },
    });
    this.addCommand({
      id: 'r2p-paste-gpt-answer',
      name: 'GPT 답변 붙여넣기',
      callback: () => {
        const path = requireMeeting(this.app, this.settings);
        if (path && !missingKey(this.settings, 'llm')) new PasteAnswerModal(this.app, getDeps, path).open();
      },
    });
    this.addCommand({
      id: 'r2p-ask-about-meeting',
      name: '회의에 대해 질문하기',
      callback: () => {
        const path = requireMeeting(this.app, this.settings);
        if (path && !missingKey(this.settings, 'llm')) new AskModal(this.app, getDeps, path).open();
      },
    });
    this.addCommand({
      id: 'r2p-assign-speakers',
      name: '화자 이름 지정',
      callback: () => {
        const path = requireMeeting(this.app, this.settings);
        if (path) new SpeakersModal(this.app, getDeps, path).open();
      },
    });
    this.addCommand({
      id: 'r2p-setup',
      name: 'R2P 초기 설정',
      callback: async () => {
        const r = await ensureScaffold(getDeps(), true);
        if (r.error) new Notice(`초기 설정 실패: ${r.error}`);
        else new Notice(`초기 설정 완료: 새로 만든 파일 ${r.written.length}개, 이미 있어 건너뜀 ${r.skipped.length}개`);
      },
    });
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
