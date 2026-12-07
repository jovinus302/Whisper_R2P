// Voice model files: pinned (URL, size, SHA-256), downloaded once after the user agreed, verified before every use.
// A file that does not match its pinned hash is never loaded. Pure: file IO, HTTP and hashing are injected.

export interface VoiceAssetSpec {
  /** File name in the plugin's voice folder and in the release. */
  name: string;
  /** What it is, for the user. */
  label: string;
  bytes: number;
  sha256: string;
}

/** Release the files are attached to (the release that ships the feature; tags have no "v" prefix). */
export const VOICE_RELEASE_TAG = '0.2.19';
export const VOICE_RELEASE_BASE = `https://github.com/jovinus302/Whisper_R2P/releases/download/${VOICE_RELEASE_TAG}`;

export const VOICE_ASSETS: readonly VoiceAssetSpec[] = [
  {
    name: 'campplus_zh_en_16k_advanced.onnx',
    label: '화자 목소리 모델 (CAM++, Apache-2.0)',
    bytes: 28281165,
    sha256: '53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b',
  },
  {
    name: 'ort-wasm-simd-threaded.wasm',
    label: '실행 엔진 (onnxruntime-web, MIT)',
    bytes: 14848852,
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
  },
];

/** The model file; its hash prefix identifies the model in job.voice. */
export const VOICE_MODEL_NAME = VOICE_ASSETS[0].name;
export const VOICE_WASM_NAME = VOICE_ASSETS[1].name;
export const VOICE_MODEL_ID = VOICE_ASSETS[0].sha256.slice(0, 12);
export const VOICE_TOTAL_MB = 40;

export interface AssetIO {
  exists(path: string): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  /** Moves a file; the destination may exist (the implementation replaces it). */
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdirp(folder: string): Promise<void>;
}

export type AssetCheck = { ok: true } | { ok: false; reason: 'missing' | 'size' | 'hash'; file: string };

export class VoiceAssets {
  constructor(
    private readonly io: AssetIO,
    /** `<pluginDir>/voice` */
    readonly dir: string,
    private readonly sha256Hex: (data: ArrayBuffer) => Promise<string>,
    private readonly specs: readonly VoiceAssetSpec[] = VOICE_ASSETS,
  ) {}

  path(name: string): string {
    return `${this.dir}/${name}`;
  }

  /** Reads one file and compares size and SHA-256 with the pinned values; returns the bytes only when they match. */
  async readVerified(spec: VoiceAssetSpec): Promise<{ ok: true; data: ArrayBuffer } | { ok: false; reason: 'missing' | 'size' | 'hash' }> {
    const p = this.path(spec.name);
    if (!(await this.io.exists(p))) return { ok: false, reason: 'missing' };
    const data = await this.io.readBinary(p);
    if (data.byteLength !== spec.bytes) return { ok: false, reason: 'size' };
    if ((await this.sha256Hex(data)) !== spec.sha256) return { ok: false, reason: 'hash' };
    return { ok: true, data };
  }

  /** Checks every file (hashes them, then drops the bytes). */
  async check(): Promise<AssetCheck> {
    for (const s of this.specs) {
      const r = await this.readVerified(s);
      if (!r.ok) return { ok: false, reason: r.reason, file: s.name };
    }
    return { ok: true };
  }

  /** Both files verified, as bytes for the worker. Throws a VoiceAssetError when any file is not valid. */
  async load(): Promise<{ model: ArrayBuffer; wasm: ArrayBuffer }> {
    const out: Record<string, ArrayBuffer> = {};
    for (const s of this.specs) {
      const r = await this.readVerified(s);
      if (!r.ok) throw new VoiceAssetError(r.reason, s.name);
      out[s.name] = r.data;
    }
    return { model: out[VOICE_MODEL_NAME], wasm: out[VOICE_WASM_NAME] };
  }

  /**
   * Downloads the files that are not valid yet: bytes -> verify size + hash -> `<name>.part` -> rename. An unverified
   * download is never written under the final name. Throws VoiceAssetError('download' | 'size' | 'hash').
   */
  async download(
    baseUrl: string,
    fetchBinary: (url: string) => Promise<ArrayBuffer>,
    onFile?: (spec: VoiceAssetSpec, index: number, count: number) => void,
  ): Promise<void> {
    await this.io.mkdirp(this.dir);
    for (let k = 0; k < this.specs.length; k++) {
      const s = this.specs[k];
      if ((await this.readVerified(s)).ok) continue;
      onFile?.(s, k, this.specs.length);
      let data: ArrayBuffer;
      try {
        data = await fetchBinary(`${baseUrl}/${s.name}`);
      } catch (e) {
        throw new VoiceAssetError('download', s.name, e instanceof Error ? e.message : String(e));
      }
      if (data.byteLength !== s.bytes) throw new VoiceAssetError('size', s.name);
      if ((await this.sha256Hex(data)) !== s.sha256) throw new VoiceAssetError('hash', s.name);
      const part = `${this.path(s.name)}.part`;
      await this.io.writeBinary(part, data);
      await this.io.rename(part, this.path(s.name));
    }
  }
}

export class VoiceAssetError extends Error {
  constructor(
    readonly reason: 'missing' | 'size' | 'hash' | 'download',
    readonly file: string,
    detail?: string,
  ) {
    super(`${file}: ${reason}${detail ? ` (${detail})` : ''}`);
  }
}
