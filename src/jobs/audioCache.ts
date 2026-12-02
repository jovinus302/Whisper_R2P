import { inspectAudio, releaseAudio } from '../audio';
import type { AudioSource } from '../types';
import type { JobFileIO } from './store';

/** Binary-capable file IO for the temporary audio copy (Obsidian adapter in prod, in-memory fake in tests). */
export interface AudioCacheIO extends Pick<JobFileIO, 'list' | 'remove' | 'mkdirp'> {
  exists(path: string): Promise<boolean>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer | null>;
}

/** Where a job's temporary audio copy lives and what it must look like (stored in the job file). */
export interface AudioCacheMeta {
  path: string;
  size: number;
  /** The picked file's lastModified: part of the recording fingerprint. */
  lastModified: number;
}

export const AUDIO_CACHE_DIR = 'audio-cache';

export function audioCacheDir(pluginDir: string): string {
  return `${pluginDir}/${AUDIO_CACHE_DIR}`;
}

/** `<pluginDir>/audio-cache/<fingerprint>.<ext>`. The fingerprint is hex, the extension is sanitised. */
export function audioCachePath(pluginDir: string, fingerprint: string, fileName: string): string {
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(fileName)?.[1]?.toLowerCase() ?? 'm4a';
  return `${audioCacheDir(pluginDir)}/${fingerprint}.${ext}`;
}

/** Fingerprint a cache file belongs to (name before the first dot). */
export function fingerprintOfCacheFile(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.indexOf('.');
  return dot < 0 ? base : base.slice(0, dot);
}

/** Removes every cache file of one recording. Best effort: never throws. */
export async function removeCachedAudio(io: Pick<JobFileIO, 'list' | 'remove'>, pluginDir: string, fingerprint: string): Promise<void> {
  try {
    for (const f of await io.list(audioCacheDir(pluginDir))) {
      if (fingerprintOfCacheFile(f) === fingerprint) await io.remove(f).catch(() => undefined);
    }
  } catch {
    /* nothing to remove */
  }
}

/**
 * A temporary copy of the recording of an unfinished job, kept in the plugin folder (not an indexed vault file) so a job
 * can be resumed without picking the file again. Deleted when the job finishes or is discarded.
 */
export class AudioCache {
  constructor(
    private readonly io: AudioCacheIO,
    private readonly pluginDir: string,
  ) {}

  /** True when the stored meta points at an existing file of the expected size. Never throws. */
  async isValid(meta: AudioCacheMeta | undefined, size: number): Promise<boolean> {
    if (!meta || meta.size !== size) return false;
    try {
      return await this.io.exists(meta.path);
    } catch {
      return false;
    }
  }

  /**
   * Writes the source bytes to the cache. Returns the meta to record in the job, or null when the copy could not be written
   * (out of space, no permission, ...): the caller then simply goes on without a cache. Never throws.
   */
  async store(fingerprint: string, source: AudioSource): Promise<AudioCacheMeta | null> {
    const path = audioCachePath(this.pluginDir, fingerprint, source.name);
    try {
      await this.io.mkdirp(audioCacheDir(this.pluginDir));
      // One full read, released as soon as it is written.
      let buf: ArrayBuffer | null = await source.blob.arrayBuffer();
      if (buf.byteLength !== source.blob.size) return null;
      await this.io.writeBinary(path, buf);
      buf = null;
      return { path, size: source.blob.size, lastModified: source.lastModified };
    } catch {
      await this.io.remove(path).catch(() => undefined); // do not leave a partial copy behind
      return null;
    }
  }

  /**
   * The cached recording as a File, or null when it is missing, has another size, or is not the same recording
   * (fingerprint differs). Never throws.
   */
  async load(meta: AudioCacheMeta, fileName: string, fingerprint: string): Promise<File | null> {
    try {
      if (!(await this.io.exists(meta.path))) return null;
      let buf: ArrayBuffer | null = await this.io.readBinary(meta.path);
      if (!buf || buf.byteLength !== meta.size) return null;
      const file = new File([buf], fileName, { lastModified: meta.lastModified });
      buf = null;
      try {
        const info = await inspectAudio({ blob: file, name: file.name, lastModified: file.lastModified });
        releaseAudio(info);
        return info.fingerprint === fingerprint ? file : null;
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }

  async remove(fingerprint: string): Promise<void> {
    await removeCachedAudio(this.io, this.pluginDir, fingerprint);
  }

  /** Deletes cache files whose recording has no unfinished job. Returns the number removed. Never throws. */
  async sweep(keep: ReadonlySet<string>, isBusy: () => boolean = () => false): Promise<number> {
    let removed = 0;
    try {
      for (const f of await this.io.list(audioCacheDir(this.pluginDir))) {
        if (isBusy()) break; // a run started meanwhile may be writing its copy
        if (keep.has(fingerprintOfCacheFile(f))) continue;
        await this.io.remove(f);
        removed++;
      }
    } catch {
      /* best effort */
    }
    return removed;
  }
}
