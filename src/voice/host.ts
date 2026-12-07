// Obsidian side of the speaker-matching stage: model files in the plugin folder, the one-time download confirmation,
// the Web Worker embedder. Nothing here runs at plugin load; the worker exists only while the stage runs.
import { Notice, requestUrl, type App } from 'obsidian';
import type { R2PSettings } from '../types';
import {
  VOICE_ASSETS,
  VOICE_MODEL_ID,
  VOICE_RELEASE_BASE,
  VOICE_TOTAL_MB,
  VoiceAssetError,
  VoiceAssets,
  type AssetCheck,
  type AssetIO,
} from './assets';
import { WorkerEmbedder } from './embedder';
import { createWebPcmSource } from './pcm';
import type { VoiceDeps } from './runVoice';
import { VOICE_WORKER_SOURCE } from './workerSource';

export const MSG_DOWNLOAD_FAILED = '목소리 모델을 내려받지 못해 전사 결과의 화자 표시를 그대로 사용합니다. 설정의 “목소리로 화자 맞추기”에서 직접 설치할 수 있습니다.';
export const MSG_FILE_INVALID = '목소리 모델 파일이 올바르지 않아 사용하지 않고, 전사 결과의 화자 표시를 그대로 사용합니다.';

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  let s = '';
  for (const b of d) s += b.toString(16).padStart(2, '0');
  return s;
}

function adapterAssetIO(app: App): AssetIO {
  const a = app.vault.adapter;
  return {
    exists: (p) => a.exists(p),
    readBinary: (p) => a.readBinary(p),
    writeBinary: (p, d) => a.writeBinary(p, d),
    async rename(from, to) {
      if (await a.exists(to)) await a.remove(to);
      await a.rename(from, to);
    },
    remove: (p) => a.remove(p),
    async mkdirp(folder) {
      if (!(await a.exists(folder))) await a.mkdir(folder);
    },
  };
}

async function fetchBinary(url: string): Promise<ArrayBuffer> {
  const r = await requestUrl({ url, method: 'GET', throw: false });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return r.arrayBuffer;
}

export class VoiceHost {
  readonly assets: VoiceAssets;
  private downloading: Promise<void> | null = null;

  constructor(
    private readonly app: App,
    pluginDir: string,
    private readonly settings: () => R2PSettings,
    private readonly save: () => Promise<void>,
    /** One-time question before the first download. */
    private readonly confirmDownload: (mb: number) => Promise<boolean>,
  ) {
    this.assets = new VoiceAssets(adapterAssetIO(app), `${pluginDir}/voice`, sha256Hex);
  }

  /** Release URL of the files; a hidden `voiceAssetBaseUrl` setting overrides it (the hash pin still applies). */
  private baseUrl(): string {
    const o = (this.settings() as { voiceAssetBaseUrl?: unknown }).voiceAssetBaseUrl;
    return typeof o === 'string' && o !== '' ? o.replace(/\/+$/, '') : VOICE_RELEASE_BASE;
  }

  status(): Promise<AssetCheck> {
    return this.assets.check();
  }

  /** Downloads and verifies the missing files (one download at a time). Throws VoiceAssetError. */
  download(): Promise<void> {
    if (this.downloading) return this.downloading;
    const n = new Notice('목소리 모델을 내려받는 중입니다…', 0);
    const run = this.assets
      .download(this.baseUrl(), fetchBinary, (spec, k, count) => n.setMessage(`목소리 모델을 내려받는 중입니다 (${k + 1}/${count}) · ${spec.label}`))
      .finally(() => {
        n.hide();
        this.downloading = null;
      });
    this.downloading = run;
    return run;
  }

  async remove(): Promise<void> {
    const io = adapterAssetIO(this.app);
    for (const s of VOICE_ASSETS) {
      for (const p of [this.assets.path(s.name), `${this.assets.path(s.name)}.part`]) if (await io.exists(p)) await io.remove(p);
    }
  }

  deps(): VoiceDeps {
    return {
      modelId: VOICE_MODEL_ID,
      prepare: async () => {
        const c = await this.assets.check();
        if (c.ok) return { ok: true };
        const s = this.settings();
        if (!s.voiceDownloadOk) {
          if (!(await this.confirmDownload(VOICE_TOTAL_MB))) return { ok: false, reason: 'declined' };
          s.voiceDownloadOk = true;
          await this.save();
        }
        try {
          await this.download();
          return { ok: true };
        } catch (e) {
          const reason = e instanceof VoiceAssetError ? e.reason : 'download';
          return { ok: false, reason, message: reason === 'hash' || reason === 'size' ? MSG_FILE_INVALID : MSG_DOWNLOAD_FAILED };
        }
      },
      load: async () => {
        const { model, wasm } = await this.assets.load();
        return WorkerEmbedder.create(VOICE_WORKER_SOURCE, wasm, model);
      },
      pcm: (source, info) => createWebPcmSource(source, info),
    };
  }
}
