import { importDeviceGlossary } from './app/glossary';
import { listProjectNames, myProjectsOf, setMyProjects } from './app/review';
import type { AppDeps } from './app';
import type { Route } from './ui/logic/route';
import { App, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { DEFAULT_SETTINGS, type EndpointConfig, type R2PSettings } from './types';
import { loadViewPrefs, saveViewPrefs } from './ui/localState';
import { friendlyError } from './ui/logic/errors';
import { relativeTime } from './ui/logic/jobs';
import {
  CUSTOM,
  LANGUAGE_OPTIONS,
  bytesToMb,
  connectionOk,
  mbToBytes,
  modelOptions,
  parseNumberField,
  setupSteps,
} from './ui/logic/settingsLogic';
import { VOICE_ASSETS, VOICE_RELEASE_TAG, VOICE_TOTAL_MB, type AssetCheck } from './voice/assets';
import type { VoiceHost } from './voice/host';
import { getCachedModels, refreshModels } from './ui/modelCache';

/** Lists available model ids for an endpoint (real implementation comes from the gateway module). */
export type TestConnection = (cfg: EndpointConfig) => Promise<string[]>;

/** The part of the plugin the settings tab needs (avoids importing main.ts). */
export interface SettingsHost extends Plugin {
  settings: R2PSettings;
  saveSettings(): Promise<void>;
  buildDeps(): AppDeps;
  openView(route?: Route): Promise<void>;
  voiceHost: VoiceHost;
}

interface ModelRow {
  name: string;
  desc: string;
  def: string;
  endpoint: 'transcribe' | 'llm';
  get: () => string;
  set: (v: string) => void;
}

export class R2PSettingTab extends PluginSettingTab {
  /** UI-only toggle: LLM endpoint mirrors the transcription endpoint. */
  private sameAsTranscribe: boolean;
  private testedOk = false;
  private setupEl: HTMLElement | null = null;
  private modelsEl: HTMLElement | null = null;
  /** Model rows whose user chose to type the name. */
  private readonly custom = new Set<string>();
  private fetching = false;

  constructor(
    app: App,
    private readonly host: SettingsHost,
    private readonly testConnection: TestConnection,
  ) {
    super(app, host);
    const s = host.settings;
    this.sameAsTranscribe = s.llm.baseUrl === s.transcribe.baseUrl && s.llm.apiKey === s.transcribe.apiKey;
  }

  private get s(): R2PSettings {
    return this.host.settings;
  }

  private async save(): Promise<void> {
    await this.host.saveSettings();
  }

  private syncLlmFromTranscribe(): void {
    this.s.llm.baseUrl = this.s.transcribe.baseUrl;
    this.s.llm.apiKey = this.s.transcribe.apiKey;
  }

  private keysReady(): boolean {
    const ok = (c: EndpointConfig): boolean => c.baseUrl.trim() !== '' && c.apiKey.trim() !== '';
    return ok(this.s.transcribe) && ok(this.s.llm);
  }

  // ---------------------------------------------------------------- field helpers

  private addUrl(el: HTMLElement, name: string, desc: string, get: () => string, set: (v: string) => void, def: string): void {
    const st = new Setting(el).setName(name).setDesc(`${desc} 기본값: ${def}`);
    let input!: HTMLInputElement;
    st.addText((t) => {
      input = t.inputEl;
      t.setPlaceholder(def).setValue(get()).onChange(async (v) => {
        set(v.trim());
        this.testedOk = false;
        await this.save();
        this.renderSetup();
      });
    });
    st.addExtraButton((b) =>
      b
        .setIcon('rotate-ccw')
        .setTooltip('기본값으로')
        .onClick(async () => {
          set(def);
          input.value = def;
          this.testedOk = false;
          await this.save();
          this.renderSetup();
        }),
    );
  }

  /** A key is never shown: the field stays empty and says whether one is saved. */
  private addKey(el: HTMLElement, name: string, get: () => string, set: (v: string) => void): void {
    const st = new Setting(el).setName(name).setDesc('이 기기에만 저장되고 동기화되지 않습니다. 저장된 키는 화면에 표시하지 않습니다.');
    let input!: HTMLInputElement;
    const hint = (): string => (get() !== '' ? '저장됨 — 새 키를 입력하면 바뀝니다' : '키를 입력하세요');
    st.addText((t) => {
      input = t.inputEl;
      input.type = 'password';
      input.autocomplete = 'off';
      t.setPlaceholder(hint()).onChange(async (v) => {
        const key = v.trim();
        if (key === '') return;
        set(key);
        this.testedOk = false;
        await this.save();
        this.renderSetup();
      });
    });
    st.addExtraButton((b) =>
      b
        .setIcon('trash')
        .setTooltip('저장된 키 지우기')
        .onClick(async () => {
          set('');
          input.value = '';
          input.placeholder = hint();
          this.testedOk = false;
          await this.save();
          this.renderSetup();
        }),
    );
  }

  private addTextField(el: HTMLElement, name: string, desc: string, get: () => string, set: (v: string) => void, def?: string): void {
    const st = new Setting(el).setName(name).setDesc(def !== undefined ? `${desc} 기본값: ${def}` : desc);
    let input!: HTMLInputElement;
    st.addText((t) => {
      input = t.inputEl;
      t.setValue(get()).onChange(async (v) => {
        set(v.trim());
        await this.save();
      });
    });
    if (def !== undefined) {
      st.addExtraButton((b) =>
        b
          .setIcon('rotate-ccw')
          .setTooltip('기본값으로')
          .onClick(async () => {
            set(def);
            input.value = def;
            await this.save();
          }),
      );
    }
  }

  /** Number input with inline validation; a bad value is not saved and says why. */
  private addNumber(
    el: HTMLElement,
    o: {
      name: string;
      desc: string;
      min: number;
      max: number;
      integer?: boolean;
      unit?: string;
      def: number;
      get: () => number;
      set: (v: number) => void;
      show?: (stored: number) => number;
      store?: (shown: number) => number;
    },
  ): void {
    const show = o.show ?? ((v: number) => v);
    const store = o.store ?? ((v: number) => v);
    const st = new Setting(el).setName(o.name).setDesc(`${o.desc} 기본값: ${show(o.def)}${o.unit ?? ''}, 범위 ${o.min}~${o.max}${o.unit ?? ''}.`);
    const err = st.infoEl.createDiv({ cls: 'r2p-field-error-text' });
    let input!: HTMLInputElement;
    st.addText((t) => {
      input = t.inputEl;
      input.type = 'text';
      input.inputMode = 'decimal';
      t.setValue(String(show(o.get()))).onChange(async (v) => {
        const r = parseNumberField(v, { min: o.min, max: o.max, integer: o.integer, unit: o.unit });
        if (!r.ok) {
          input.addClass('r2p-field-error');
          err.setText(r.error);
          return;
        }
        input.removeClass('r2p-field-error');
        err.setText('');
        o.set(store(r.value));
        await this.save();
      });
    });
    st.addExtraButton((b) =>
      b
        .setIcon('rotate-ccw')
        .setTooltip('기본값으로')
        .onClick(async () => {
          o.set(o.def);
          input.value = String(show(o.def));
          input.removeClass('r2p-field-error');
          err.setText('');
          await this.save();
        }),
    );
  }

  // ---------------------------------------------------------------- connection

  private async checkConnection(result: HTMLElement, button?: HTMLButtonElement): Promise<void> {
    result.removeClass('r2p-error');
    result.empty();
    if (!this.keysReady()) {
      result.addClass('r2p-error');
      result.setText('서버 주소와 API 키를 먼저 입력해 주세요.');
      return;
    }
    if (button) button.disabled = true;
    result.setText('연결을 확인하는 중…');
    try {
      const s = this.s;
      const models = await refreshModels(this.app, this.testConnection, s.transcribe);
      let n = models.length;
      if (s.llm.baseUrl !== s.transcribe.baseUrl || s.llm.apiKey !== s.transcribe.apiKey) {
        const m2 = await refreshModels(this.app, this.testConnection, s.llm);
        n = Math.max(n, m2.length);
      }
      this.testedOk = true;
      result.setText(connectionOk(n));
      new Notice(connectionOk(n));
      this.renderSetup();
      this.renderModels();
    } catch (e) {
      this.testedOk = false;
      const f = friendlyError(e);
      result.addClass('r2p-error');
      result.setText(`연결하지 못했습니다. ${f.message}${f.next ? ` ${f.next}` : ''}`);
      this.renderSetup();
    } finally {
      if (button) button.disabled = false;
    }
  }

  private renderSetup(): void {
    const el = this.setupEl;
    if (!el) return;
    el.empty();
    if (this.keysReady() && this.testedOk) return;
    if (this.keysReady() && getCachedModels(this.app, this.s.transcribe.baseUrl)) return;
    const card = el.createDiv({ cls: 'r2p-setup-card' });
    card.createDiv({ cls: 'r2p-setup-title', text: '처음 설정' });
    card.createDiv({ cls: 'r2p-setup-text', text: '회사 LLM 게이트웨이의 서버 주소와 API 키를 넣고 연결을 확인하면 녹음을 처리할 수 있습니다.' });
    const ol = card.createEl('ol', { cls: 'r2p-setup-steps' });
    for (const step of setupSteps(this.s, this.testedOk)) {
      ol.createEl('li', { cls: step.done ? 'r2p-setup-step is-done' : 'r2p-setup-step', text: step.label });
    }
    const result = card.createDiv({ cls: 'r2p-test-result' });
    const row = card.createDiv({ cls: 'r2p-setup-actions' });
    const btn = row.createEl('button', { text: '연결 확인', cls: 'mod-cta' });
    btn.addEventListener('click', () => void this.checkConnection(result, btn));
  }

  // ---------------------------------------------------------------- models

  private renderModels(): void {
    const el = this.modelsEl;
    if (!el) return;
    el.empty();
    const s = this.s;
    const rows: ModelRow[] = [
      { name: '음성 인식 모델', desc: '녹음을 글로 옮길 때 사용합니다 (오디오 입력을 지원하는 모델).', def: DEFAULT_SETTINGS.transcribe.model, endpoint: 'transcribe', get: () => s.transcribe.model, set: (v) => (s.transcribe.model = v) },
      { name: '정리 모델', desc: '회의록 정리와 프로젝트 맥락 갱신에 사용합니다.', def: DEFAULT_SETTINGS.llm.summarizeModel, endpoint: 'llm', get: () => s.llm.summarizeModel, set: (v) => (s.llm.summarizeModel = v) },
      { name: '경량 모델', desc: '프로젝트 분류 같은 간단한 작업에 사용합니다.', def: DEFAULT_SETTINGS.llm.lightModel, endpoint: 'llm', get: () => s.llm.lightModel, set: (v) => (s.llm.lightModel = v) },
      { name: '질문·조언 모델', desc: 'GPT 답변 조언과 회의 질문에 사용합니다. ‘말로 고치기’도 조언 모델을 씁니다.', def: DEFAULT_SETTINGS.llm.adviseModel, endpoint: 'llm', get: () => s.llm.adviseModel, set: (v) => (s.llm.adviseModel = v) },
    ];
    const cache = getCachedModels(this.app, s.llm.baseUrl);
    const tcache = getCachedModels(this.app, s.transcribe.baseUrl);
    for (const r of rows) this.modelRow(el, r, r.endpoint === 'transcribe' ? tcache?.models ?? null : cache?.models ?? null);

    const at = Math.max(cache?.at ?? 0, tcache?.at ?? 0);
    const refresh = new Setting(el)
      .setName('모델 목록')
      .setDesc(at > 0 ? `서버에서 가져온 목록입니다. 마지막 갱신: ${relativeTime(at, Date.now())}` : '아직 서버에서 목록을 가져오지 않았습니다.');
    const msg = refresh.infoEl.createDiv({ cls: 'r2p-test-result' });
    refresh.addButton((b) =>
      b.setButtonText('목록 새로고침').onClick(async () => {
        if (!this.keysReady()) {
          msg.addClass('r2p-error');
          msg.setText('서버 주소와 API 키를 먼저 입력해 주세요.');
          return;
        }
        b.setDisabled(true);
        msg.removeClass('r2p-error');
        msg.setText('불러오는 중…');
        const ok = await this.fetchModels();
        b.setDisabled(false);
        if (!ok.ok) {
          msg.addClass('r2p-error');
          msg.setText(`목록을 가져오지 못했습니다. ${ok.message} 모델 이름은 직접 입력해도 됩니다.`);
        } else this.renderModels();
      }),
    );
  }

  private async fetchModels(): Promise<{ ok: true } | { ok: false; message: string }> {
    if (this.fetching) return { ok: true };
    this.fetching = true;
    try {
      const s = this.s;
      await refreshModels(this.app, this.testConnection, s.transcribe);
      if (s.llm.baseUrl !== s.transcribe.baseUrl) await refreshModels(this.app, this.testConnection, s.llm);
      this.testedOk = true;
      this.renderSetup();
      return { ok: true };
    } catch (e) {
      const f = friendlyError(e);
      return { ok: false, message: `${f.message}${f.next ? ` ${f.next}` : ''}` };
    } finally {
      this.fetching = false;
    }
  }

  private modelRow(el: HTMLElement, r: ModelRow, models: string[] | null): void {
    const cur = r.get();
    const opts = modelOptions(models, cur, r.def);
    const typing = opts.length === 0 || this.custom.has(r.name);
    const st = new Setting(el).setName(r.name).setDesc(`${r.desc} 기본값: ${r.def}`);
    let text: HTMLInputElement | null = null;
    const saveText = async (v: string): Promise<void> => {
      if (v.trim() === '') return;
      r.set(v.trim());
      await this.save();
    };
    if (opts.length > 0) {
      st.addDropdown((d) => {
        for (const o of opts) d.addOption(o.value, o.label);
        d.setValue(typing ? CUSTOM : cur);
        d.onChange(async (v) => {
          if (v === CUSTOM) {
            this.custom.add(r.name);
            if (text) {
              text.removeClass('r2p-hidden');
              text.focus();
            }
            return;
          }
          this.custom.delete(r.name);
          text?.addClass('r2p-hidden');
          r.set(v);
          await this.save();
        });
      });
    }
    const wrap = el.createDiv({ cls: 'r2p-model-custom-wrap' });
    text = wrap.createEl('input', { type: 'text', cls: 'r2p-model-custom', attr: { 'aria-label': `${r.name} 직접 입력`, placeholder: '모델 이름 직접 입력' } });
    text.value = cur;
    if (!typing) text.addClass('r2p-hidden');
    text.addEventListener('input', () => void saveText(text!.value));
    if (opts.length === 0) {
      wrap.createDiv({ cls: 'r2p-hint', text: '서버에서 모델 목록을 가져오면 목록에서 고를 수 있습니다. (아래 “목록 새로고침”)' });
    }
    st.addExtraButton((b) =>
      b
        .setIcon('rotate-ccw')
        .setTooltip('기본값으로')
        .onClick(async () => {
          r.set(r.def);
          this.custom.delete(r.name);
          await this.save();
          this.renderModels();
        }),
    );
  }

  // ---------------------------------------------------------------- tab

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('r2p-settings');
    const s = this.s;

    this.setupEl = containerEl.createDiv();
    this.renderSetup();

    // ---- 연결 ----
    new Setting(containerEl).setName('연결').setHeading();
    this.addUrl(containerEl, '서버 주소', '전사와 정리 요청을 보낼 게이트웨이 주소.', () => s.transcribe.baseUrl, (v) => {
      s.transcribe.baseUrl = v;
      if (this.sameAsTranscribe) this.syncLlmFromTranscribe();
    }, DEFAULT_SETTINGS.transcribe.baseUrl);
    this.addKey(containerEl, 'API 키', () => s.transcribe.apiKey, (v) => {
      s.transcribe.apiKey = v;
      if (this.sameAsTranscribe) this.syncLlmFromTranscribe();
    });
    new Setting(containerEl)
      .setName('요약·질문도 같은 서버와 키 사용')
      .setDesc('끄면 정리·질문용 서버 주소와 API 키를 따로 입력합니다.')
      .addToggle((t) =>
        t.setValue(this.sameAsTranscribe).onChange(async (v) => {
          this.sameAsTranscribe = v;
          if (v) this.syncLlmFromTranscribe();
          await this.save();
          this.display();
        }),
      );
    if (!this.sameAsTranscribe) {
      this.addUrl(containerEl, '정리·질문 서버 주소', '정리와 질문 요청을 보낼 주소.', () => s.llm.baseUrl, (v) => {
        s.llm.baseUrl = v;
      }, DEFAULT_SETTINGS.llm.baseUrl);
      this.addKey(containerEl, '정리·질문 API 키', () => s.llm.apiKey, (v) => {
        s.llm.apiKey = v;
      });
    }
    const check = new Setting(containerEl).setName('연결 확인').setDesc('서버에 접속해 사용할 수 있는 모델 목록을 불러옵니다.');
    const result = check.infoEl.createDiv({ cls: 'r2p-test-result' });
    check.addButton((b) => {
      b.setButtonText('연결 확인');
      b.onClick(() => void this.checkConnection(result, b.buttonEl));
    });

    // ---- 모델 ----
    new Setting(containerEl).setName('모델').setHeading();
    this.modelsEl = containerEl.createDiv();
    this.renderModels();
    if (this.keysReady() && !getCachedModels(this.app, s.transcribe.baseUrl)) {
      void this.fetchModels().then((r) => {
        if (r.ok && this.modelsEl?.isConnected) this.renderModels();
      });
    }

    // ---- 녹음 처리 ----
    new Setting(containerEl).setName('녹음 처리').setHeading();
    this.addNumber(containerEl, {
      name: '구간 최대 길이',
      desc: '긴 녹음을 이 길이로 나눠 전사합니다. 길수록 요청 수가 줄지만, 실패하면 다시 할 부분이 커집니다.',
      min: 5,
      max: 1800,
      integer: true,
      unit: '초',
      def: DEFAULT_SETTINGS.maxSegmentSeconds,
      get: () => s.maxSegmentSeconds,
      set: (v) => (s.maxSegmentSeconds = v),
    });
    this.addNumber(containerEl, {
      name: '구간 최대 크기',
      desc: '구간 하나를 서버로 보낼 때의 오디오 크기 상한입니다.',
      min: 1,
      max: 24,
      unit: 'MB',
      def: DEFAULT_SETTINGS.maxSegmentBytes,
      get: () => s.maxSegmentBytes,
      set: (v) => (s.maxSegmentBytes = v),
      show: bytesToMb,
      store: mbToBytes,
    });
    this.addNumber(containerEl, {
      name: '서버 오류 시 자동 재시도 시간',
      desc: '서버가 일시적으로 응답하지 않을 때(5xx, 요청 과다, 연결 끊김) 이 시간 동안 스스로 기다렸다가 다시 시도합니다. 0이면 끕니다.',
      min: 0,
      max: 480,
      integer: true,
      unit: '분',
      def: DEFAULT_SETTINGS.outageRetryMinutes,
      get: () => s.outageRetryMinutes,
      set: (v) => (s.outageRetryMinutes = v),
    });
    new Setting(containerEl)
      .setName('처리 중 녹음 사본 보관')
      .setDesc('처리가 끝나기 전까지만 녹음 사본을 플러그인 폴더에 임시로 보관해, 중단된 작업을 파일을 다시 고르지 않고 이어서 처리합니다. 처리가 끝나거나 작업 기록을 삭제하면 사본도 지워집니다. 끄면 이어서 처리할 때 파일을 다시 골라야 합니다.')
      .addToggle((t) =>
        t.setValue(s.keepAudioCopy).onChange(async (v) => {
          s.keepAudioCopy = v;
          await this.save();
        }),
      );
    this.voiceSettings(containerEl);
    new Setting(containerEl).setName('자동 정리').setHeading();
    new Setting(containerEl)
      .setName('회의 제목 자동 생성')
      .setDesc('제목을 비워 두거나 파일 이름 그대로 두면, 요약할 때 회의 내용으로 짧은 제목을 만듭니다.')
      .addToggle((t) =>
        t.setValue(s.autoTitle).onChange(async (v) => {
          s.autoTitle = v;
          await this.save();
        }),
      );
    new Setting(containerEl)
      .setName('맞는 프로젝트가 없으면 새로 만들기')
      .setDesc('기존 프로젝트 중 맞는 것이 없고 회의가 분명히 새 프로젝트에 관한 것일 때만 새로 만듭니다. 끄면 미분류에 두고 추천만 표시합니다. 회의 화면에서 언제든 다른 프로젝트로 옮길 수 있습니다.')
      .addToggle((t) =>
        t.setValue(s.autoCreateProject).onChange(async (v) => {
          s.autoCreateProject = v;
          await this.save();
        }),
      );
    new Setting(containerEl)
      .setName('화자 지정 후 요약 다시 만들기')
      .setDesc('전사 직후 만든 요약은 이름 없는 화자(화자1, 화자2…) 기준입니다. 켜 두면 모든 화자에 이름을 지정했을 때 요약을 한 번 자동으로 다시 만듭니다(모델 호출 1~2회). 직접 고친 요약과 검토 완료 회의는 자동으로 바꾸지 않습니다.')
      .addToggle((t) =>
        t.setValue(s.autoResummarizeAfterSpeakers).onChange(async (v) => {
          s.autoResummarizeAfterSpeakers = v;
          await this.save();
        }),
      );
    new Setting(containerEl)
      .setName('녹음 파일을 고르면 바로 시작')
      .setDesc('파일을 고르면 제목·프로젝트·참석자를 자동으로 정해 바로 처리합니다. 직접 정하려면 ‘세부 지정’을 먼저 펼치세요.')
      .addToggle((t) =>
        t.setValue(s.quickStart).onChange(async (v) => {
          s.quickStart = v;
          await this.save();
        }),
      );
    this.langSetting(containerEl, '음성 언어', '녹음에서 쓰는 말', () => s.language, (v) => (s.language = v), DEFAULT_SETTINGS.language);
    this.langSetting(containerEl, '정리본 언어', '회의록을 쓰는 언어', () => s.outputLanguage, (v) => (s.outputLanguage = v), DEFAULT_SETTINGS.outputLanguage);
    // ---- 용어집 ----
    new Setting(containerEl).setName('용어집').setHeading();
    new Setting(containerEl)
      .setName('용어집으로 전사 자동 교정')
      .setDesc('새로 전사한 회의에서 용어집의 틀린 표기를 바른 표기로 바꿉니다. 회의 제목·요약·프로젝트 분류도 고친 전사로 만듭니다.')
      .addToggle((t) =>
        t.setValue(s.glossaryAutoFix).onChange(async (v) => {
          s.glossaryAutoFix = v;
          await this.save();
        }),
      );
    new Setting(containerEl)
      .setName('용어집 열기')
      .setDesc('기억한 용어를 보고 고치는 화면입니다.')
      .addButton((b) => b.setButtonText('용어집 열기').onClick(() => void this.host.openView({ screen: 'glossary' })));
    new Setting(containerEl)
      .setName('이 기기 전용 용어')
      .setDesc('이 기기의 설정에만 저장되어 다른 기기와 동기화되지 않습니다. 함께 쓰려면 ‘용어집으로 옮기기’를 누르세요. 프로젝트 노트의 “용어집”은 자동으로 함께 쓰입니다.')
      .addTextArea((t) => {
        t.inputEl.rows = 3;
        t.setValue(s.glossary.join(', ')).onChange(async (v) => {
          s.glossary = v
            .split(/[,\n]/)
            .map((x) => x.trim())
            .filter((x) => x !== '');
          await this.save();
        });
      })
      .addButton((b) =>
        b
          .setButtonText('용어집으로 옮기기')
          .setDisabled(s.glossary.length === 0)
          .onClick(async () => {
            b.setDisabled(true);
            try {
              const r = await importDeviceGlossary(this.host.buildDeps());
              new Notice(`용어 ${r.added}개를 용어집으로 옮겼습니다.`);
              this.display();
            } catch (e) {
              new Notice(`용어를 옮기지 못했습니다: ${friendlyError(e).message}`);
              b.setDisabled(false);
            }
          }),
      );

    // ---- 리뷰 인텔리전스 ----
    new Setting(containerEl).setName('리뷰 인텔리전스').setHeading();
    new Setting(containerEl)
      .setName('회의에서 리뷰 신호 분석')
      .setDesc('회의를 처리할 때 리뷰어의 지적·질문·평가 기준을 뽑아 Intelligence 폴더에 모읍니다. 회의마다 모델 호출이 1회 늘고, 내 프로젝트가 아닌 회의에 일반적인 지적이 있으면 내 프로젝트마다 1회씩 더 부릅니다. 회의 노트는 바꾸지 않습니다.')
      .addToggle((t) =>
        t.setValue(s.reviewIntel.enabled).onChange(async (v) => {
          s.reviewIntel = { ...s.reviewIntel, enabled: v };
          await this.save();
        }),
      );
    const mineEl = containerEl.createDiv();
    void this.renderMyProjects(mineEl);
    new Setting(containerEl)
      .setName('리뷰 레이더 열기')
      .setDesc('다른 프로젝트 리뷰에서 나온 지적이 내 프로젝트에 어떤 의미인지, 예상 질문과 사전 리뷰를 보는 화면입니다.')
      .addButton((b) => b.setButtonText('리뷰 레이더 열기').onClick(() => void this.host.openView({ screen: 'radar' })));

    // ---- 노트 저장 위치 ----
    new Setting(containerEl).setName('노트 저장 위치').setHeading();
    this.addTextField(containerEl, '회의 폴더', '회의·전사·프로젝트·인물 노트를 만들 볼트 안 폴더. 바꿔도 기존 노트는 옮겨지지 않습니다.', () => s.rootFolder, (v) => (s.rootFolder = v), DEFAULT_SETTINGS.rootFolder);
    new Setting(containerEl)
      .setName('전사 전문 저장')
      .setDesc('전사 전문을 회의 노트와 함께 볼트에 저장합니다.')
      .addToggle((t) =>
        t.setValue(s.saveTranscript).onChange(async (v) => {
          s.saveTranscript = v;
          await this.save();
        }),
      );

    // ---- 화면 ----
    new Setting(containerEl).setName('화면').setHeading();
    new Setting(containerEl)
      .setName('시작할 때 R2P 회의 화면 열기')
      .setDesc('이 기기에서 Obsidian을 열면 R2P 회의 화면을 먼저 보여줍니다. 모바일에서는 기본으로 켜져 있고, 다른 기기에는 영향을 주지 않습니다. 모바일 도구 막대에는 "회의 화면 열기" 명령을 추가해 쓸 수 있습니다.')
      .addToggle((t) =>
        t.setValue(loadViewPrefs(this.app).openOnStart).onChange((v) => {
          saveViewPrefs(this.app, { openOnStart: v });
        }),
      );

    // ---- 고급 ----
    const adv = containerEl.createEl('details', { cls: 'r2p-adv' });
    adv.createEl('summary', { text: '고급' });
    this.addNumber(adv, {
      name: '구간 겹침',
      desc: '구간 경계에서 말이 잘리지 않도록 겹치는 길이입니다.',
      min: 0,
      max: 30,
      integer: true,
      unit: '초',
      def: DEFAULT_SETTINGS.overlapSeconds,
      get: () => s.overlapSeconds,
      set: (v) => (s.overlapSeconds = v),
    });
    this.addNumber(adv, {
      name: '최근 회의 수',
      desc: '맥락으로 함께 쓸 이전 회의 개수입니다.',
      min: 0,
      max: 10,
      integer: true,
      def: DEFAULT_SETTINGS.recentMeetings,
      get: () => s.recentMeetings,
      set: (v) => (s.recentMeetings = v),
    });
    this.addNumber(adv, {
      name: '프롬프트 최대 글자 수',
      desc: 'GPT에 보내려고 복사하거나 질문할 때의 길이 상한입니다.',
      min: 5000,
      max: 400000,
      integer: true,
      def: DEFAULT_SETTINGS.maxPromptChars,
      get: () => s.maxPromptChars,
      set: (v) => (s.maxPromptChars = v),
    });
  }

  /** 목소리로 화자 맞추기 (실험적): mode, model files status, download / delete, manual install. */
  private voiceSettings(el: HTMLElement): void {
    const s = this.s;
    new Setting(el).setName('화자 맞추기 (실험적)').setHeading();
    new Setting(el)
      .setName('목소리로 화자 맞추기')
      .setDesc('전사가 끝난 뒤, 녹음 속 목소리로 같은 사람을 다시 묶어 “화자N” 표시를 바로잡습니다. 이 기기 안에서만 처리하며 녹음이나 목소리 정보를 서버로 보내거나 저장하지 않습니다. 자동 = 구간이 2개 이상인 녹음, 항상 = 모든 녹음, 끔 = 전사 결과의 화자 표시를 그대로 씁니다. 긴 녹음은 몇 분 걸릴 수 있고, 진행 중에 “건너뛰기”를 누를 수 있습니다. 기본값: 자동')
      .addDropdown((d) =>
        d
          .addOption('auto', '자동')
          .addOption('always', '항상')
          .addOption('off', '끔')
          .setValue(s.voiceSpeakers)
          .onChange(async (v) => {
            s.voiceSpeakers = v === 'always' || v === 'off' ? v : 'auto';
            await this.save();
          }),
      );
    new Setting(el)
      .setName('내용으로 나누기 제안')
      .setDesc('질문 바로 뒤에 다른 사람의 답이 붙어 한 발언으로 적힌 곳을 찾아 나누기를 제안합니다. 찾기를 누르면 해당 발언과 앞뒤 발언 일부를 정리 모델과 같은 서버의 경량 모델로 보냅니다(화자 이름은 보내지 않습니다). 기본값: 켬')
      .addToggle((t) =>
        t.setValue(s.qaSplitSuggest).onChange(async (v) => {
          s.qaSplitSuggest = v;
          await this.save();
        }),
      );
    const row = new Setting(el).setName('목소리 모델 파일').setDesc('확인하는 중…');
    const paint = (c: AssetCheck | null, busy = false): void => {
      row.clear();
      row.setName('목소리 모델 파일');
      row.setDesc(
        c === null
          ? '확인하는 중…'
          : c.ok
            ? '설치됨 (크기·해시 확인 완료)'
            : `설치되지 않음 · 처음 필요할 때 약 ${VOICE_TOTAL_MB}MB를 GitHub 릴리스에서 한 번 내려받습니다 (확인 후).${c.reason === 'missing' ? '' : ' 파일이 올바르지 않아 사용하지 않습니다.'}`,
      );
      if (c && !c.ok) {
        row.addButton((b) =>
          b
            .setButtonText(busy ? '내려받는 중…' : '내려받기')
            .setDisabled(busy)
            .onClick(async () => {
              paint(c, true);
              try {
                await this.host.voiceHost.download();
                s.voiceDownloadOk = true;
                await this.save();
              } catch (e) {
                new Notice(`내려받지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, 8000);
              }
              paint(await this.host.voiceHost.status());
            }),
        );
      }
      if (c?.ok) {
        row.addButton((b) =>
          b.setButtonText('삭제').onClick(async () => {
            await this.host.voiceHost.remove();
            paint(await this.host.voiceHost.status());
          }),
        );
      }
    };
    paint(null);
    void this.host.voiceHost.status().then(paint, () => paint({ ok: false, reason: 'missing', file: '' }));
    const dir = this.host.voiceHost.assets.dir;
    const manual = new Setting(el).setName('직접 설치').setDesc(
      `회사 네트워크 등으로 내려받을 수 없으면 릴리스(${VOICE_RELEASE_TAG})에서 아래 파일을 받아 이 폴더에 넣으세요: ${dir}/ — ${VOICE_ASSETS.map((a) => `${a.name} (${a.bytes} 바이트, SHA-256 ${a.sha256})`).join(' · ')}. 해시가 다르면 사용하지 않습니다. 모델: 3D-Speaker CAM++ (Apache-2.0), 실행 엔진: onnxruntime-web (MIT).`,
    );
    manual.descEl.addClass('r2p-voice-manual');
  }

  /** "내 프로젝트" toggles; the project list is read from the vault, so this part fills in asynchronously. */
  private async renderMyProjects(el: HTMLElement): Promise<void> {
    const head = new Setting(el)
      .setName('내 프로젝트')
      .setDesc('내가 맡은 프로젝트입니다. 다른 프로젝트의 리뷰에서 나온 지적을 이 프로젝트 기준으로 정리해 리뷰 레이더에 보여 줍니다. 볼트(Intelligence 폴더)에 저장되어 동기화하는 모든 기기가 같은 목록을 씁니다.');
    let projects: string[];
    let mine: string[];
    try {
      const deps = this.host.buildDeps();
      projects = await listProjectNames(deps);
      mine = await myProjectsOf(deps); // the vault note: the same list on every device
    } catch (e) {
      head.setDesc(`프로젝트 목록을 읽지 못했습니다: ${friendlyError(e).message}`);
      return;
    }
    // projects chosen earlier whose note is gone stay listed so they can be switched off
    const names = [...projects, ...mine.filter((p) => !projects.includes(p))];
    if (names.length === 0) {
      head.setDesc('아직 프로젝트가 없습니다. 회의를 처리하면 프로젝트가 생깁니다.');
      return;
    }
    for (const name of names) {
      new Setting(el)
        .setName(name)
        .setClass('r2p-setting-sub')
        .addToggle((t) =>
          t.setValue(mine.includes(name)).onChange(async (v) => {
            const cur = mine.filter((p) => p !== name);
            try {
              mine = await setMyProjects(this.host.buildDeps(), v ? [...cur, name] : cur);
            } catch (e) {
              new Notice(`내 프로젝트를 저장하지 못했습니다: ${friendlyError(e).message}`);
            }
          }),
        );
    }
  }

  private langSetting(el: HTMLElement, name: string, desc: string, get: () => string, set: (v: string) => void, def: string): void {
    const st = new Setting(el).setName(name).setDesc(`${desc} 기본값: ${def}`);
    st.addDropdown((d) => {
      const opts = [...LANGUAGE_OPTIONS];
      if (!opts.some((o) => o.value === get())) opts.unshift({ value: get(), label: `${get()} (목록에 없음)` });
      for (const o of opts) d.addOption(o.value, o.label);
      d.setValue(get());
      d.onChange(async (v) => {
        set(v);
        await this.save();
      });
    });
  }
}
