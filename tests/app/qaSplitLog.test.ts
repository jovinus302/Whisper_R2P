import { describe, expect, it } from 'vitest';
import {
  QA_LOG_MAX,
  QA_LOG_VERSION,
  QaSplitLog,
  labelKind,
  manualMergeDraft,
  manualReassignDraft,
  manualRenameDrafts,
  manualSplitDraft,
  parseLog,
  partKind,
  sanitizeDraft,
  summarizeEvents,
  suggestionDrafts,
  type QaLogEvent,
  type SplitSuggestion,
} from '../../src/app';
import type { Transcript } from '../../src/types';

class MemIO {
  files = new Map<string, string>();
  fail = false;
  async read(p: string) {
    if (this.fail) throw new Error('io');
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    if (this.fail) throw new Error('io');
    this.files.set(p, c);
  }
}
const P = 'plugins/x/qa-split-log.jsonl';
const mk = (io = new MemIO(), at = new Date(2026, 10, 30, 14, 0, 0)) => ({ io, log: new QaSplitLog(io, P, '0.2.24', () => at) });

const transcript: Transcript = {
  durationSec: 300,
  gaps: [],
  utterances: [
    { startSec: 0, speaker: '이도윤', text: '일정을 확인하겠습니다.' },
    { startSec: 30, speaker: '김하늘', text: '하늘님, 보고서 다 됐어요? 네, 어제 올렸습니다.' },
    { startSec: 60, speaker: '박서준', text: '다음으로 넘어가죠.' },
  ],
} as unknown as Transcript;

const suggestion: SplitSuggestion = {
  index: 1,
  label: '김하늘',
  startSec: 30,
  text: '하늘님, 보고서 다 됐어요? 네, 어제 올렸습니다.',
  cuts: [1],
  speakers: ['김하늘', '이도윤'],
  confidence: 'high',
  reason: '답',
  strength: 'strong',
  evidence: [{ at: 1, rules: ['q-mark', 'a-strong'], flags: ['vocative'], cls: 'strong', qChars: 14, aChars: 12, confidence: 'high', whoKind: 'neighbour-prev' }],
  runId: 'r1',
  pieceCount: 2,
  blockChars: 30,
  model: 'light',
};

describe('QaSplitLog storage', () => {
  it('appends events with id, ts, version and schema, one JSON line each', async () => {
    const { io, log } = mk();
    const [e] = log.append([{ type: 'manual-merge', meeting: 'R2P/x.md', blockStart: 5 }]);
    await log.flush();
    expect(e).toMatchObject({ v: QA_LOG_VERSION, ver: '0.2.24', type: 'manual-merge' });
    expect(e.id).toBeTruthy();
    expect(io.files.get(P)!.trim().split('\n')).toHaveLength(1);
    expect((await log.read())[0].id).toBe(e.id);
  });

  it('trims to the newest events', async () => {
    const { io, log } = mk();
    io.files.set(P, Array.from({ length: QA_LOG_MAX }, (_, i) => JSON.stringify({ v: 1, id: `o${i}`, ts: 't', ver: 'x', type: 'manual-merge' })).join('\n'));
    log.append([{ type: 'manual-merge' }, { type: 'manual-merge' }]);
    const all = await log.read();
    expect(all).toHaveLength(QA_LOG_MAX);
    expect(all[0].id).toBe('o2');
  });

  it('tolerates a corrupt file and a failing io', async () => {
    const { io, log } = mk();
    io.files.set(P, 'garbage\n{"v":1,"id":"a","ts":"t","ver":"x","type":"manual-merge"}\n{broken');
    expect(parseLog(io.files.get(P)!)).toHaveLength(1);
    log.append([{ type: 'manual-merge' }]);
    expect(await log.read()).toHaveLength(2);
    io.fail = true;
    log.append([{ type: 'manual-merge' }]);
    await expect(log.flush()).resolves.toBeUndefined();
    expect(await log.read()).toEqual([]);
  });

  it('reset empties the log', async () => {
    const { log } = mk();
    log.append([{ type: 'manual-merge' }]);
    await log.reset();
    expect(await log.read()).toEqual([]);
  });

  it('ignores other schema versions in the summary', () => {
    const e = { v: 99, id: 'a', ts: 't', ver: 'x', type: 'manual-merge' } as QaLogEvent;
    expect(summarizeEvents([e]).events).toBe(0);
  });
});

describe('no text or names in the log', () => {
  it('sanitizeDraft drops unknown keys such as text and speaker names', () => {
    const d = sanitizeDraft({ type: 'manual-split', text: '본문', speaker: '김하늘', attendees: ['이도윤'], blockStart: 3, cuts: [1] }) as Record<string, unknown>;
    expect(Object.keys(d).sort()).toEqual(['blockStart', 'cuts', 'type']);
  });

  const allowed = {
    'suggestion': ['type', 'outcome', 'runId', 'meeting', 'blockStart', 'at', 'pieces', 'rules', 'flags', 'cls', 'qChars', 'aChars', 'blockChars', 'confidence', 'whoKind', 'model', 'promptVer', 'preticked', 'speakerChanged', 'finalKind'],
    'manual-split': ['type', 'meeting', 'blockStart', 'pieces', 'blockChars', 'cuts', 'cutRules', 'preselected', 'partChars', 'partKinds', 'detectionRun'],
    'manual-merge': ['type', 'meeting', 'blockStart', 'blockChars', 'prevStart', 'prevChars', 'origin', 'prevOrigin'],
    'manual-reassign': ['type', 'meeting', 'scope', 'count', 'fromKind', 'toKind', 'blockStart', 'lastStart'],
  } as const;

  it('every event type has exactly its documented key set and contains no name or text', async () => {
    const { log } = mk();
    const drafts = [
      suggestionDrafts(suggestion, 'applied', 'R2P/x.md', { preticked: true, speakerChanged: false, finalKinds: ['kept-original', 'neighbour-prev'] })[0],
      manualSplitDraft({ meeting: 'R2P/x.md', transcript, index: 1, cuts: [1], preselected: [1], parts: [{ speaker: '김하늘', lines: ['하늘님, 보고서 다 됐어요?'] }, { speaker: '이도윤', lines: ['네, 어제 올렸습니다.'] }], detectionRun: false }),
      await manualMergeDraft(log, { meeting: 'R2P/x.md', transcript, index: 2 }),
      manualReassignDraft({ meeting: 'R2P/x.md', transcript, scope: 'one', changed: [1], from: '김하늘', to: '화자 9' }),
    ];
    const evs = log.append(drafts);
    expect(evs).toHaveLength(4);
    for (const e of evs) {
      const base = new Set(['v', 'id', 'ts', 'ver']);
      const keys = Object.keys(e).filter((k) => !base.has(k)).sort();
      expect(keys).toEqual([...allowed[e.type as keyof typeof allowed]].sort());
    }
    const dump = JSON.stringify(evs);
    for (const t of ['김하늘', '이도윤', '박서준', '보고서', '올렸습니다']) expect(dump).not.toContain(t);
    expect(evs[1].partKinds).toEqual(['kept-original', 'neighbour-prev']);
    expect(evs[1].cutRules).toEqual(['q-mark+a-strong']);
    expect(evs[3]).toMatchObject({ fromKind: 'named-existing', toKind: 'generic-new' });
  });

  it('manualRenameDrafts: one kinds-only reassign per renamed speaker, none for a speaker without lines', () => {
    const drafts = manualRenameDrafts({ meeting: 'R2P/x.md', transcript, renamed: { 김하늘: '화자 9', 유령: '박하나' } });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ type: 'manual-reassign', scope: 'rename', count: 1, fromKind: 'named-existing', toKind: 'generic-new', blockStart: 30, lastStart: 30 });
    const dump = JSON.stringify(drafts);
    for (const t of ['김하늘', '박하나', '유령']) expect(dump).not.toContain(t);
  });

  it('undone events reference the original id and carry no text', async () => {
    const { log } = mk();
    const handle = {};
    log.link(handle, log.append(suggestionDrafts(suggestion, 'applied', 'R2P/x.md', { preticked: true })));
    log.undone(handle);
    const all = await log.read();
    const u = all.find((e) => e.type === 'undone')!;
    expect(u.ref).toBe(all[0].id);
    expect(u.of).toBe('suggestion');
    log.undone(handle); // second undo of the same handle: nothing more
    expect((await log.read()).filter((e) => e.type === 'undone')).toHaveLength(1);
  });
});

describe('merge origin lookup', () => {
  it('knows blocks that came from an applied suggestion or a manual split', async () => {
    const { log } = mk();
    log.append(suggestionDrafts(suggestion, 'applied', 'R2P/x.md', { preticked: true }));
    log.append([{ type: 'manual-split', meeting: 'R2P/x.md', blockStart: 60 }]);
    expect(await log.origins('R2P/x.md', [30, 60, 0])).toEqual(['suggestion', 'manual-split', 'none']);
    expect(await log.origins('R2P/other.md', [30])).toEqual(['none']);
  });
});

describe('summarizeEvents', () => {
  it('precision per class, confidence and rule; model-rejected counted apart; manual coverage', async () => {
    const { log } = mk();
    const ev = (outcome: 'applied' | 'rejected' | 'cancelled' | 'model-rejected', over: Partial<SplitSuggestion['evidence'][number]> = {}, speakerChanged = false) =>
      suggestionDrafts({ ...suggestion, evidence: [{ ...suggestion.evidence[0], ...over }] }, outcome, 'R2P/x.md', { preticked: true, speakerChanged })[0];
    const h1 = {};
    log.link(h1, log.append([ev('applied', {}, true)]));
    log.append([ev('applied'), ev('rejected'), ev('cancelled'), ev('model-rejected')]);
    log.append([ev('applied', { cls: 'weak', confidence: 'medium', rules: ['q-weak-ending', 'a-weak'] }), ev('rejected', { cls: 'weak', confidence: 'medium', rules: ['q-weak-ending', 'a-weak'] })]);
    log.undone(h1);
    log.append([
      { type: 'manual-split', cutRules: ['q-mark+a-strong', 'none'], detectionRun: true },
      { type: 'manual-split', cutRules: ['none'], detectionRun: false },
      { type: 'manual-merge' },
      { type: 'manual-reassign' },
    ]);
    const s = await log.summarize();
    expect(s.byClass.strong).toMatchObject({ suggested: 4, applied: 2, rejected: 1, cancelled: 1, modelRejected: 1, undone: 1, speakerChanged: 1 });
    expect(s.byClass.strong.precision).toBeCloseTo((2 - 1) / 4);
    expect(s.byClass.weak.precision).toBeCloseTo(0.5);
    expect(s.byConfidence.medium.applied).toBe(1);
    expect(s.byRule['q-mark'].applied).toBe(2);
    expect(s.byRule['q-weak-ending'].rejected).toBe(1);
    expect(s.manual).toMatchObject({ splits: 2, merges: 1, reassigns: 1, cuts: 3, flaggedCuts: 1, missedAfterRun: 1 });
    expect(s.manual.coverage).toBeCloseTo(1 / 3);
  });

  it('skipped-stale suggestions are kept in the log but left out of every count and precision', async () => {
    const { log } = mk();
    const ev = (outcome: 'applied' | 'skipped-stale') => suggestionDrafts(suggestion, outcome, 'R2P/x.md', { preticked: true })[0];
    log.append([ev('applied'), ev('skipped-stale'), ev('skipped-stale')]);
    const all = await log.read();
    expect(all.filter((e) => e.outcome === 'skipped-stale')).toHaveLength(2);
    const s = await log.summarize();
    expect(s.byClass.strong).toMatchObject({ suggested: 1, applied: 1, rejected: 0, cancelled: 0, modelRejected: 0 });
    expect(s.byClass.strong.precision).toBe(1);
    expect(s.byRule['q-mark']).toMatchObject({ suggested: 1, applied: 1 });
  });

  it('is empty-safe', () => {
    const s = summarizeEvents([]);
    expect(s.byClass.strong.precision).toBeNull();
    expect(s.manual.coverage).toBeNull();
  });
});

describe('kinds', () => {
  const generic = (s: string): boolean => /^화자 \d+$/.test(s);
  it('partKind never carries a name', () => {
    const o = { label: 'A', prev: 'B', next: 'C', existing: ['A', 'B', 'C', 'D'], generic };
    expect(partKind('A', o)).toBe('kept-original');
    expect(partKind('B', o)).toBe('neighbour-prev');
    expect(partKind('C', o)).toBe('neighbour-next');
    expect(partKind('D', o)).toBe('other-existing');
    expect(partKind('화자 7', o)).toBe('new-generic');
    expect(partKind('E', o)).toBe('new-typed');
  });
  it('labelKind', () => {
    expect(labelKind('화자 1', ['화자 1'], generic)).toBe('generic-existing');
    expect(labelKind('X', [], generic)).toBe('named-new');
  });
});
