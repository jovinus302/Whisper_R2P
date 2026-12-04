import { debounce, TFile, type App, type Plugin, type TAbstractFile } from 'obsidian';
import { digestMeetingNote, type NoteDigest } from '../../app/meetingReadModel';
import { parseKinds, type ParsedKinds } from '../../kinds/model';
import { vaultPaths } from '../../vault';
import { buildMeetingRow, sortRows, type MeetingRow } from '../logic/meetingRows';

const WARM_UP_MAX = 500;
const WARM_UP_BATCH = 20;
const WARM_UP_INTERVAL_MS = 100;
const CONCURRENCY = 3;

/** Plugin-level meeting row index (metadataCache frontmatter) with lazily loaded digests (summary line, open actions). */
export class MeetingIndex {
  private cache: MeetingRow[] | null = null;
  private resolved = false;
  private readonly digests = new Map<string, { mtime: number; digest: NoteDigest }>();
  private readonly subscribers = new Set<() => void>();
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private active = 0;
  private warmedUp = false;
  private warmTimer: number | null = null;
  private readonly notify = debounce(() => this.fire(), 250, true);
  private kindsCache: ParsedKinds = parseKinds(null);
  private kindsLoaded = false;
  private readonly reloadKinds = debounce(() => void this.loadKinds(), 300, true);

  constructor(
    private readonly app: App,
    private readonly getRoot: () => string,
  ) {}

  /** Registers listeners on the plugin (call once in onload). */
  attach(plugin: Plugin): void {
    const mc = this.app.metadataCache;
    plugin.registerEvent(
      mc.on('changed', (file) => {
        if (!this.isUnderMeetings(file.path)) return;
        this.digests.delete(file.path);
        this.markDirty();
      }),
    );
    const onKindsNote = (f: TAbstractFile, oldPath?: string): void => {
      const p = this.kindsPath();
      if (f.path === p || oldPath === p) this.reloadKinds();
    };
    plugin.registerEvent(this.app.vault.on('modify', (f) => onKindsNote(f)));
    plugin.registerEvent(this.app.vault.on('create', (f) => onKindsNote(f)));
    plugin.registerEvent(this.app.vault.on('delete', (f) => onKindsNote(f)));
    plugin.registerEvent(this.app.vault.on('rename', (f, old) => onKindsNote(f, old)));
    plugin.registerEvent(
      mc.on('resolved', () => {
        this.resolved = true;
        this.markDirty();
      }),
    );
    plugin.registerEvent(
      this.app.vault.on('delete', (f: TAbstractFile) => {
        if (!this.isUnderMeetings(f.path)) return;
        this.digests.delete(f.path);
        this.markDirty();
      }),
    );
    plugin.registerEvent(
      this.app.vault.on('rename', (f: TAbstractFile, oldPath: string) => {
        if (!this.isUnderMeetings(f.path) && !this.isUnderMeetings(oldPath)) return;
        this.digests.delete(oldPath);
        this.markDirty();
      }),
    );
  }

  /**
   * The meeting-kind list (note `Meeting Kinds.md`, or the built-in defaults while it is missing). Cached; loaded on
   * first use and reloaded (debounced) when the note changes, after which the subscribers are called.
   */
  kinds(): ParsedKinds {
    if (!this.kindsLoaded) {
      this.kindsLoaded = true;
      void this.loadKinds();
    }
    return this.kindsCache;
  }

  private kindsPath(): string {
    return vaultPaths(this.getRoot()).meetingKinds;
  }

  private async loadKinds(): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(this.kindsPath());
    let text: string | null = null;
    if (f instanceof TFile) {
      try {
        text = await this.app.vault.read(f);
      } catch {
        text = null;
      }
    }
    this.kindsCache = parseKinds(text);
    this.fire();
  }

  ready(): boolean {
    if (this.resolved) return true;
    if (!this.app.workspace.layoutReady) return false;
    const files = this.app.vault.getMarkdownFiles();
    return files.length === 0 || files.some((f) => this.app.metadataCache.getFileCache(f) !== null);
  }

  /** Sorted newest first; rebuilt lazily when dirty. */
  rows(): MeetingRow[] {
    if (this.cache) return this.cache;
    const dir = this.meetingsDir();
    const prefix = `${dir}/`;
    const rows: MeetingRow[] = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!f.path.startsWith(prefix)) continue;
      const row = buildMeetingRow(
        { path: f.path, basename: f.basename, mtime: f.stat.mtime },
        this.app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined,
        dir,
      );
      if (row) rows.push(row);
    }
    this.cache = sortRows(rows);
    if (!this.warmedUp && this.cache.length > 0 && this.cache.length <= WARM_UP_MAX) {
      this.warmedUp = true;
      this.warmUp(this.cache.map((r) => r.path));
    }
    return this.cache;
  }

  /** undefined = not loaded yet (or stale). */
  digest(path: string): NoteDigest | undefined {
    const e = this.digests.get(path);
    if (!e) return undefined;
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile && f.stat.mtime !== e.mtime) return undefined;
    return e.digest;
  }

  /** Queued, concurrency 3, skips fresh cache entries. */
  requestDigests(paths: string[]): void {
    for (const p of paths) {
      if (this.queued.has(p) || this.digest(p) !== undefined) continue;
      this.queued.add(p);
      this.queue.push(p);
    }
    this.pump();
  }

  subscribe(fn: () => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** E.g. root folder changed. */
  invalidateAll(): void {
    this.digests.clear();
    this.kindsLoaded = false;
    this.warmedUp = false;
    this.markDirty();
  }

  private meetingsDir(): string {
    return vaultPaths(this.getRoot()).meetingsDir;
  }

  private isUnderMeetings(path: string): boolean {
    return path.startsWith(`${this.meetingsDir()}/`);
  }

  private markDirty(): void {
    this.cache = null;
    this.notify();
  }

  private fire(): void {
    for (const fn of [...this.subscribers]) {
      try {
        fn();
      } catch {
        // a broken subscriber must not stop the others
      }
    }
  }

  private warmUp(paths: string[]): void {
    let i = 0;
    const step = (): void => {
      this.warmTimer = null;
      this.requestDigests(paths.slice(i, i + WARM_UP_BATCH));
      i += WARM_UP_BATCH;
      if (i < paths.length) this.warmTimer = window.setTimeout(step, WARM_UP_INTERVAL_MS);
    };
    step();
  }

  private pump(): void {
    while (this.active < CONCURRENCY && this.queue.length > 0) {
      const path = this.queue.shift() as string;
      this.active += 1;
      void this.load(path).finally(() => {
        this.active -= 1;
        this.queued.delete(path);
        if (this.queue.length === 0 && this.active === 0) this.notify();
        this.pump();
      });
    }
  }

  private async load(path: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return;
    const mtime = f.stat.mtime;
    try {
      const text = await this.app.vault.cachedRead(f);
      this.digests.set(path, { mtime, digest: digestMeetingNote(path, text) });
    } catch {
      // Cache the failure for this mtime so the list does not retry in a loop; a change retriggers.
      this.digests.set(path, { mtime, digest: { summaryLine: null, canonical: 'none', openActions: 0, unreadable: true } });
    }
  }
}
