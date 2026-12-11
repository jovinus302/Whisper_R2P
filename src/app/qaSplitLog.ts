/**
 * Hidden, device-local event log of how split suggestions and manual block edits turn out, so the detector can be tuned
 * later. JSON lines in the plugin's own folder (not data.json, not the vault), newest `QA_LOG_MAX` events, schema
 * version `v`. Only the allowlisted fields below are ever written: no transcript text, no speaker/person names, no
 * attendee data (meeting path + block start time + piece indices locate a spot instead). A log failure is swallowed:
 * it never blocks an edit or surfaces to the user. No UI, no network.
 */

export const QA_LOG_VERSION = 1;
export const QA_LOG_MAX = 3000;
export const QA_LOG_FILE = 'qa-split-log.jsonl';
/** Bump whenever the model prompt text (src/llm/prompts/qaSplit.ts) changes. */
export const QA_PROMPT_VERSION = 'qa-split-p1';

export type QaLogType = 'suggestion' | 'manual-split' | 'manual-merge' | 'manual-reassign' | 'undone';
export type QaOutcome = 'applied' | 'rejected' | 'cancelled' | 'model-rejected' | 'skipped-stale';
export type QaWhoKind = 'original' | 'neighbour-prev' | 'neighbour-next' | 'other-existing' | 'new' | 'unmappable';
export type QaPartKind = 'kept-original' | 'neighbour-prev' | 'neighbour-next' | 'other-existing' | 'new-generic' | 'new-typed';

export interface QaLogEvent {
  v: number;
  id: string;
  ts: string;
  ver: string;
  type: QaLogType;
  /** suggestion events */
  outcome?: QaOutcome;
  runId?: string;
  /** vault path of the meeting note, and where in its transcript the spot is (no text). */
  meeting?: string;
  blockStart?: number;
  /** piece index of the cut (suggestion events) */
  at?: number;
  pieces?: number;
  /** stable rule ids that fired for the cut ([] = proposed by the model only) */
  rules?: string[];
  flags?: string[];
  cls?: 'strong' | 'weak';
  qChars?: number;
  aChars?: number;
  blockChars?: number;
  confidence?: 'high' | 'medium';
  whoKind?: QaWhoKind;
  model?: string;
  promptVer?: string;
  preticked?: boolean;
  speakerChanged?: boolean;
  finalKind?: QaPartKind;
  /** manual-split */
  cuts?: number[];
  cutRules?: string[];
  preselected?: number[];
  partChars?: number[];
  partKinds?: QaPartKind[];
  detectionRun?: boolean;
  /** manual-merge */
  prevStart?: number;
  prevChars?: number;
  origin?: string;
  prevOrigin?: string;
  /** manual-reassign */
  scope?: string;
  count?: number;
  fromKind?: string;
  toKind?: string;
  lastStart?: number;
  /** undone: the event it reverts and its type */
  ref?: string;
  of?: string;
}

export type QaLogDraft = Omit<QaLogEvent, 'v' | 'id' | 'ts' | 'ver'>;

type FieldKind = 'string' | 'number' | 'boolean' | 'numbers' | 'strings';
const FIELDS: Record<string, FieldKind> = {
  type: 'string',
  outcome: 'string',
  runId: 'string',
  meeting: 'string',
  blockStart: 'number',
  at: 'number',
  pieces: 'number',
  rules: 'strings',
  flags: 'strings',
  cls: 'string',
  qChars: 'number',
  aChars: 'number',
  blockChars: 'number',
  confidence: 'string',
  whoKind: 'string',
  model: 'string',
  promptVer: 'string',
  preticked: 'boolean',
  speakerChanged: 'boolean',
  finalKind: 'string',
  cuts: 'numbers',
  cutRules: 'strings',
  preselected: 'numbers',
  partChars: 'numbers',
  partKinds: 'strings',
  detectionRun: 'boolean',
  prevStart: 'number',
  prevChars: 'number',
  origin: 'string',
  prevOrigin: 'string',
  scope: 'string',
  count: 'number',
  fromKind: 'string',
  toKind: 'string',
  lastStart: 'number',
  ref: 'string',
  of: 'string',
};
const STR_MAX = 200;

/** Copies only allowlisted, correctly typed fields: anything else (text, names …) is dropped. */
export function sanitizeDraft(raw: Record<string, unknown>): QaLogDraft | null {
  const out: Record<string, unknown> = {};
  for (const [k, kind] of Object.entries(FIELDS)) {
    const x = raw[k];
    if (x === undefined) continue;
    if (kind === 'string' && typeof x === 'string') out[k] = x.slice(0, STR_MAX);
    else if (kind === 'number' && typeof x === 'number' && Number.isFinite(x)) out[k] = x;
    else if (kind === 'boolean' && typeof x === 'boolean') out[k] = x;
    else if (kind === 'numbers' && Array.isArray(x) && x.every((n) => typeof n === 'number' && Number.isFinite(n))) out[k] = x.slice(0, 100);
    else if (kind === 'strings' && Array.isArray(x) && x.every((n) => typeof n === 'string')) out[k] = x.slice(0, 100).map((n: string) => n.slice(0, STR_MAX));
  }
  return typeof out.type === 'string' ? (out as unknown as QaLogDraft) : null;
}

export interface QaLogIO {
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
}

export function parseLog(text: string | null): QaLogEvent[] {
  const out: QaLogEvent[] = [];
  for (const line of (text ?? '').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if (o && typeof o === 'object' && typeof o.v === 'number' && typeof o.id === 'string' && typeof o.ts === 'string' && typeof o.type === 'string') out.push(o as unknown as QaLogEvent);
    } catch {
      /* a corrupt line is skipped */
    }
  }
  return out;
}

export interface QaStat {
  suggested: number;
  applied: number;
  rejected: number;
  cancelled: number;
  modelRejected: number;
  undone: number;
  speakerChanged: number;
  /** (applied - undone) / (applied + rejected + cancelled); null when nothing was decided. */
  precision: number | null;
}
export interface QaLogSummary {
  events: number;
  byClass: Record<'strong' | 'weak', QaStat>;
  byConfidence: Record<'high' | 'medium', QaStat>;
  byRule: Record<string, QaStat>;
  manual: {
    splits: number;
    merges: number;
    reassigns: number;
    /** manual cuts, how many the regex prefilter flagged, share flagged (null without cuts), cuts nobody flagged after a detection run. */
    cuts: number;
    flaggedCuts: number;
    coverage: number | null;
    missedAfterRun: number;
    undone: number;
  };
}

const emptyStat = (): QaStat => ({ suggested: 0, applied: 0, rejected: 0, cancelled: 0, modelRejected: 0, undone: 0, speakerChanged: 0, precision: null });

function finish(s: QaStat): QaStat {
  const decided = s.applied + s.rejected + s.cancelled;
  s.precision = decided === 0 ? null : (s.applied - s.undone) / decided;
  return s;
}

/** Counts and precision per class / confidence bucket / rule id, plus the manual-edit coverage. Ignores other schema versions. */
export function summarizeEvents(all: readonly QaLogEvent[]): QaLogSummary {
  const events = all.filter((e) => e.v === QA_LOG_VERSION);
  const cls = { strong: emptyStat(), weak: emptyStat() };
  const conf = { high: emptyStat(), medium: emptyStat() };
  const rules: Record<string, QaStat> = {};
  const m = { splits: 0, merges: 0, reassigns: 0, cuts: 0, flaggedCuts: 0, coverage: null as number | null, missedAfterRun: 0, undone: 0 };
  const buckets = (e: QaLogEvent): QaStat[] => {
    const b: QaStat[] = [];
    if (e.cls) b.push(cls[e.cls]);
    if (e.confidence) b.push(conf[e.confidence]);
    for (const r of e.rules ?? []) b.push((rules[r] ??= emptyStat()));
    return b;
  };
  const byId = new Map(events.map((e) => [e.id, e]));
  for (const e of events) {
    if (e.type === 'suggestion') {
      if (e.outcome === 'skipped-stale') continue;
      for (const s of buckets(e)) {
        if (e.outcome === 'model-rejected') {
          s.modelRejected += 1;
          continue;
        }
        s.suggested += 1;
        if (e.outcome === 'applied') s.applied += 1;
        else if (e.outcome === 'rejected') s.rejected += 1;
        else if (e.outcome === 'cancelled') s.cancelled += 1;
        if (e.outcome === 'applied' && e.speakerChanged) s.speakerChanged += 1;
      }
    } else if (e.type === 'undone') {
      const orig = e.ref ? byId.get(e.ref) : undefined;
      if (orig?.type === 'suggestion') for (const s of buckets(orig)) s.undone += 1;
      else m.undone += 1;
    } else if (e.type === 'manual-split') {
      m.splits += 1;
      for (const r of e.cutRules ?? []) {
        m.cuts += 1;
        if (r !== 'none') m.flaggedCuts += 1;
        else if (e.detectionRun) m.missedAfterRun += 1;
      }
    } else if (e.type === 'manual-merge') m.merges += 1;
    else if (e.type === 'manual-reassign') m.reassigns += 1;
  }
  m.coverage = m.cuts === 0 ? null : m.flaggedCuts / m.cuts;
  for (const s of [...Object.values(cls), ...Object.values(conf), ...Object.values(rules)]) finish(s);
  return { events: events.length, byClass: cls, byConfidence: conf, byRule: rules, manual: m };
}

let seq = 0;

export class QaSplitLog {
  private chain: Promise<void> = Promise.resolve();
  private readonly links = new WeakMap<object, QaLogEvent[]>();
  private readonly runs = new Set<string>();

  constructor(
    private readonly io: QaLogIO,
    private readonly path: string,
    private readonly version: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Queues the events for writing (serialized, failure-tolerant) and returns them with their ids. */
  append(drafts: readonly (QaLogDraft | Record<string, unknown>)[]): QaLogEvent[] {
    const ts = this.now().toISOString();
    const events: QaLogEvent[] = [];
    for (const d of drafts) {
      const s = sanitizeDraft(d as Record<string, unknown>);
      if (!s) continue;
      seq += 1;
      events.push({ v: QA_LOG_VERSION, id: `${this.now().getTime().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`, ts, ver: this.version, ...s });
    }
    if (events.length === 0) return events;
    this.chain = this.chain.then(async () => {
      try {
        const old = parseLog(await this.io.read(this.path).catch(() => null));
        const next = [...old, ...events].slice(-QA_LOG_MAX);
        await this.io.write(this.path, next.map((e) => JSON.stringify(e)).join('\n') + '\n');
      } catch {
        /* a log failure never reaches the user */
      }
    });
    return events;
  }

  /** Resolves when queued writes are done. */
  async flush(): Promise<void> {
    await this.chain;
  }

  async read(): Promise<QaLogEvent[]> {
    await this.flush();
    try {
      return parseLog(await this.io.read(this.path));
    } catch {
      return [];
    }
  }

  async summarize(): Promise<QaLogSummary> {
    return summarizeEvents(await this.read());
  }

  async reset(): Promise<void> {
    await this.flush();
    this.chain = this.chain.then(async () => {
      try {
        await this.io.write(this.path, '');
      } catch {
        /* ignore */
      }
    });
    await this.chain;
  }

  /** Remembers which events an undo handle reverts (an object the UI keeps for its "되돌리기" action). */
  link(handle: object, events: readonly QaLogEvent[]): void {
    if (events.length > 0) this.links.set(handle, [...events]);
  }

  /** Logs `undone` events for what `handle` reverted (copies the class fields so counts need no lookup). */
  undone(handle: object): void {
    const evs = this.links.get(handle);
    if (!evs) return;
    this.links.delete(handle);
    this.append(
      evs.map((e) => ({
        type: 'undone' as const,
        ref: e.id,
        of: e.type,
        ...(e.meeting !== undefined ? { meeting: e.meeting } : {}),
        ...(e.blockStart !== undefined ? { blockStart: e.blockStart } : {}),
      })),
    );
  }

  markRun(meeting: string): void {
    this.runs.add(meeting);
  }

  /** A detection run happened for this meeting (this session or earlier, found in the log). */
  async ranFor(meeting: string): Promise<boolean> {
    if (this.runs.has(meeting)) return true;
    return (await this.read()).some((e) => e.type === 'suggestion' && e.meeting === meeting);
  }

  /** Where blocks starting at `starts` came from: an applied suggestion, an earlier manual split, or none. */
  async origins(meeting: string, starts: readonly number[]): Promise<string[]> {
    const evs = (await this.read()).filter((e) => e.meeting === meeting);
    return starts.map((s) => {
      if (evs.some((e) => e.type === 'suggestion' && e.outcome === 'applied' && e.blockStart === s)) return 'suggestion';
      if (evs.some((e) => e.type === 'manual-split' && e.blockStart === s)) return 'manual-split';
      return 'none';
    });
  }
}

/** Kind of a part's speaker relative to the block, its neighbours and the meeting's speakers (never the name). */
export function partKind(name: string, o: { label: string; prev: string | null; next: string | null; existing: readonly string[]; generic: (s: string) => boolean; typed?: boolean }): QaPartKind {
  if (name === o.label) return 'kept-original';
  if (name === o.prev) return 'neighbour-prev';
  if (name === o.next) return 'neighbour-next';
  if (o.existing.includes(name)) return 'other-existing';
  return o.generic(name) && !o.typed ? 'new-generic' : 'new-typed';
}

/** "generic|named" + "existing|new" (in this meeting) of a speaker string, for reassign events. */
export function labelKind(name: string, existing: readonly string[], generic: (s: string) => boolean): string {
  return `${generic(name) ? 'generic' : 'named'}-${existing.includes(name) ? 'existing' : 'new'}`;
}
