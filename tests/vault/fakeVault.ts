import type { VaultAdapter } from '../../src/types';

/** In-memory VaultAdapter mirroring src/platform/vault.ts semantics: list() returns full file paths only. */
export class FakeVault implements VaultAdapter {
  files = new Map<string, string>();
  folders = new Set<string>();
  /** Successful writes in order. */
  writes: string[] = [];
  /** Return true to make the n-th write attempt (1-based, counting attempts) throw. */
  failOnWrite: ((path: string, attempt: number) => boolean) | null = null;
  /** Paths moved to the trash, in order. */
  trashed: string[] = [];
  private attempts = 0;

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.files.set(k, v);
  }

  async read(path: string): Promise<string | null> {
    const v = this.files.get(path);
    return v === undefined ? null : v;
  }

  async write(path: string, content: string): Promise<void> {
    this.attempts += 1;
    if (this.failOnWrite && this.failOnWrite(path, this.attempts)) throw new Error(`fake write failure: ${path}`);
    this.files.set(path, content);
    this.writes.push(path);
  }

  async exists(path: string): Promise<boolean> {
    if (this.files.has(path) || this.folders.has(path)) return true;
    const prefix = path.replace(/\/+$/, '') + '/';
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return true;
    return false;
  }

  async list(folder: string): Promise<string[]> {
    const f = folder.replace(/\/+$/, '');
    const prefix = f === '' ? '' : f + '/';
    return [...this.files.keys()]
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
      .sort();
  }

  async mkdirp(folder: string): Promise<void> {
    this.folders.add(folder.replace(/\/+$/, ''));
  }

  async trash(p: string): Promise<void> {
    if (this.files.delete(p)) this.trashed.push(p);
  }

  async rmdirIfEmpty(folder: string): Promise<boolean> {
    const f = folder.replace(/\/+$/, '');
    const prefix = f + '/';
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return false;
    return this.folders.delete(f);
  }

  /** Snapshot helper for byte-for-byte assertions. */
  get(path: string): string {
    const v = this.files.get(path);
    if (v === undefined) throw new Error(`missing file in FakeVault: ${path}`);
    return v;
  }
}
