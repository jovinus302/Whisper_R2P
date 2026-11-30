import { App, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import type { EndpointConfig, R2PSettings } from './types';

/** Lists available model ids for an endpoint (real implementation comes from the gateway module). */
export type TestConnection = (cfg: EndpointConfig) => Promise<string[]>;

/** The part of the plugin the settings tab needs (avoids importing main.ts). */
export interface SettingsHost extends Plugin {
  settings: R2PSettings;
  saveSettings(): Promise<void>;
}

export class R2PSettingTab extends PluginSettingTab {
  /** UI-only toggle: LLM endpoint mirrors the transcription endpoint. */
  private sameAsTranscribe: boolean;

  constructor(
    app: App,
    private readonly host: SettingsHost,
    private readonly testConnection: TestConnection,
  ) {
    super(app, host);
    const s = host.settings;
    this.sameAsTranscribe =
      s.llm.baseUrl === s.transcribe.baseUrl && s.llm.apiKey === s.transcribe.apiKey;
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

  private addText(
    el: HTMLElement,
    name: string,
    desc: string,
    get: () => string,
    set: (v: string) => void,
    opts: { secret?: boolean; placeholder?: string } = {},
  ): Setting {
    return new Setting(el)
      .setName(name)
      .setDesc(desc)
      .addText((t) => {
        if (opts.secret) t.inputEl.type = 'password';
        if (opts.placeholder) t.setPlaceholder(opts.placeholder);
        t.setValue(get()).onChange(async (v) => {
          set(v.trim());
          await this.save();
        });
      });
  }

  private addNumber(
    el: HTMLElement,
    name: string,
    desc: string,
    get: () => number,
    set: (v: number) => void,
  ): void {
    new Setting(el)
      .setName(name)
      .setDesc(desc)
      .addText((t) => {
        t.inputEl.type = 'number';
        t.setValue(String(get())).onChange(async (v) => {
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) return;
          set(n);
          await this.save();
        });
      });
  }

  private addTestButton(el: HTMLElement, label: string, getCfg: () => EndpointConfig): void {
    const result = el.createDiv({ cls: 'r2p-test-result' });
    new Setting(el)
      .setName(`${label} 연결 테스트`)
      .setDesc('엔드포인트에 접속해 사용 가능한 모델 목록을 조회합니다.')
      .addButton((b) =>
        b.setButtonText('연결 테스트').onClick(async () => {
          b.setDisabled(true);
          result.setText('테스트 중...');
          result.removeClass('r2p-error');
          try {
            const models = await this.testConnection(getCfg());
            result.setText(`연결 성공: 모델 ${models.length}개`);
            new Notice(`연결 성공: 모델 ${models.length}개`);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            result.addClass('r2p-error');
            result.setText(`연결 실패: ${msg}`);
          } finally {
            b.setDisabled(false);
          }
        }),
      );
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.s;

    // ---- Transcription endpoint ----
    new Setting(containerEl).setName('전사 (음성 인식) 엔드포인트').setHeading();
    this.addText(containerEl, 'Base URL', '전사 요청을 보낼 서버 주소', () => s.transcribe.baseUrl, (v) => {
      s.transcribe.baseUrl = v;
      if (this.sameAsTranscribe) this.syncLlmFromTranscribe();
    });
    this.addText(
      containerEl,
      'API 키',
      '이 기기에만 저장됩니다.',
      () => s.transcribe.apiKey,
      (v) => {
        s.transcribe.apiKey = v;
        if (this.sameAsTranscribe) this.syncLlmFromTranscribe();
      },
      { secret: true },
    );
    this.addText(containerEl, '전사 모델', '음성 인식에 사용할 모델 이름', () => s.transcribe.model, (v) => {
      s.transcribe.model = v;
    });
    this.addTestButton(containerEl, '전사', () => ({
      baseUrl: s.transcribe.baseUrl,
      apiKey: s.transcribe.apiKey,
    }));

    // ---- LLM endpoint ----
    new Setting(containerEl).setName('LLM (정리/요약) 엔드포인트').setHeading();
    new Setting(containerEl)
      .setName('LLM 설정을 전사와 동일하게')
      .setDesc('켜면 LLM의 Base URL과 API 키가 전사 설정을 따릅니다.')
      .addToggle((t) =>
        t.setValue(this.sameAsTranscribe).onChange(async (v) => {
          this.sameAsTranscribe = v;
          if (v) this.syncLlmFromTranscribe();
          await this.save();
          this.display();
        }),
      );
    if (!this.sameAsTranscribe) {
      this.addText(containerEl, 'Base URL', 'LLM 요청을 보낼 서버 주소', () => s.llm.baseUrl, (v) => {
        s.llm.baseUrl = v;
      });
      this.addText(
        containerEl,
        'API 키',
        '이 기기에만 저장됩니다.',
        () => s.llm.apiKey,
        (v) => {
          s.llm.apiKey = v;
        },
        { secret: true },
      );
    }
    this.addText(containerEl, '정리 모델', '회의록 정리에 사용', () => s.llm.summarizeModel, (v) => {
      s.llm.summarizeModel = v;
    });
    this.addText(containerEl, '경량 모델', '간단한 작업(제목, 분류 등)에 사용', () => s.llm.lightModel, (v) => {
      s.llm.lightModel = v;
    });
    this.addText(containerEl, '질문/조언 모델', '회의에 대해 질문할 때 사용', () => s.llm.adviseModel, (v) => {
      s.llm.adviseModel = v;
    });
    this.addTestButton(containerEl, 'LLM', () => ({ baseUrl: s.llm.baseUrl, apiKey: s.llm.apiKey }));

    // ---- Language ----
    new Setting(containerEl).setName('언어').setHeading();
    this.addText(containerEl, '음성 언어', '녹음 언어 코드 (예: ko, en)', () => s.language, (v) => {
      s.language = v;
    });
    this.addText(containerEl, '출력 언어', '정리본 작성 언어 코드', () => s.outputLanguage, (v) => {
      s.outputLanguage = v;
    });

    // ---- Segments ----
    new Setting(containerEl).setName('녹음 분할').setHeading();
    this.addNumber(containerEl, '구간 최대 길이 (초)', '긴 녹음을 이 길이로 나눠 전사합니다. 기본 15분(900초), 허용 범위 5~1800초.', () => s.maxSegmentSeconds, (v) => {
      s.maxSegmentSeconds = v;
    });
    this.addNumber(containerEl, '구간 최대 크기 (바이트)', '구간당 업로드 크기 상한. 기본 약 20MB(20000000), 허용 범위 1~24MB.', () => s.maxSegmentBytes, (v) => {
      s.maxSegmentBytes = v;
    });
    this.addNumber(containerEl, '구간 겹침 (초)', '구간 경계에서 말이 잘리지 않도록 겹치는 길이', () => s.overlapSeconds, (v) => {
      s.overlapSeconds = v;
    });

    // ---- Output ----
    new Setting(containerEl).setName('저장 및 맥락').setHeading();
    this.addText(containerEl, '루트 폴더', '회의 노트를 저장할 볼트 내 폴더', () => s.rootFolder, (v) => {
      s.rootFolder = v;
    });
    this.addNumber(containerEl, '최근 회의 수', '맥락으로 함께 쓸 이전 회의 개수', () => s.recentMeetings, (v) => {
      s.recentMeetings = v;
    });
    this.addNumber(containerEl, '프롬프트 최대 글자 수', '복사/질문용 프롬프트 길이 상한', () => s.maxPromptChars, (v) => {
      s.maxPromptChars = v;
    });
    new Setting(containerEl)
      .setName('전사 전문 저장')
      .setDesc('전사 전문을 노트와 함께 볼트에 저장합니다.')
      .addToggle((t) =>
        t.setValue(s.saveTranscript).onChange(async (v) => {
          s.saveTranscript = v;
          await this.save();
        }),
      );
    new Setting(containerEl)
      .setName('기본 용어집')
      .setDesc('전사할 때 힌트로 전달할 고유명사/전문용어. 쉼표 또는 줄바꿈으로 구분합니다. 프로젝트 노트의 "용어집"은 자동으로 함께 쓰입니다.')
      .addTextArea((t) => {
        t.inputEl.rows = 3;
        t.setValue(s.glossary.join(', ')).onChange(async (v) => {
          s.glossary = v
            .split(/[,\n]/)
            .map((x) => x.trim())
            .filter((x) => x !== '');
          await this.save();
        });
      });
  }
}
