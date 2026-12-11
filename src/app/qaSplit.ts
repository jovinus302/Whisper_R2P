/**
 * "나누기 제안": finds blocks where a question and the answer of another voice were written as one speaker. Regex
 * prefilter (src/transcript/qaSplit) -> the light model confirms and picks the speakers from stand-in tokens. Reads only,
 * never writes; applying goes through `splitBlocks`.
 */
import { confirmQaSplits } from '../llm/qaSplit';
import type { QaContextLine, QaModelItem } from '../llm/prompts/qaSplit';
import { contextSpeakers, fallbackSpeaker, findQaCandidates, type QaCandidate } from '../transcript/qaSplit';
import { splitPieces, type Piece } from '../transcript/splitBlock';
import type { Utterance } from '../types';
import { QA_PROMPT_VERSION, type QaLogDraft, type QaOutcome, type QaPartKind, type QaWhoKind } from './qaSplitLog';
import { notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';

export interface SplitSuggestion {
  index: number;
  label: string;
  startSec: number;
  text: string;
  /** Piece indices of `splitPieces(text)` where a new part starts. */
  cuts: number[];
  /** Per part; [0] = label; null = a fresh generic label (the UI resolves it). */
  speakers: (string | null)[];
  confidence: 'high' | 'medium';
  reason: string;
  /** Heuristic class of the strongest cut (for the local outcome log). */
  strength: 'strong' | 'weak';
  /** Per cut (same order as `cuts`): evidence for the local log, no text or names. */
  evidence: CutEvidence[];
  runId: string;
  pieceCount: number;
  blockChars: number;
  model: string;
}

export interface CutEvidence {
  at: number;
  rules: string[];
  flags: string[];
  cls: 'strong' | 'weak';
  qChars: number;
  aChars: number;
  confidence: 'high' | 'medium';
  whoKind: QaWhoKind;
}

export const QA_SUGGEST = { maxBlocks: 120, batch: 8, workers: 2 } as const;

const DEPS_MODEL = (deps: AppDeps): string => notesConfig(deps.settings).models.light;

function toItem(utts: readonly Utterance[], c: QaCandidate): { item: QaModelItem; tokens: Map<string, string>; prev: string | null; next: string | null; pieces: number } {
  const u = utts[c.index];
  const ctx = contextSpeakers(utts, c.index);
  const real = new Map<string, string>();
  for (const [t, sp] of ctx.tokens) real.set(sp, t);
  const tokenOf = (sp: string | null): string => (sp === u.speaker ? 'S0' : sp !== null ? (real.get(sp) ?? 'S?') : 'S?');
  const inWindow = (i: number): boolean => Math.abs(utts[i].startSec - u.startSec) <= 180;
  const before: number[] = [];
  const after: number[] = [];
  for (let k = 2; k >= 1; k--) if (utts[c.index - k] && inWindow(c.index - k)) before.push(c.index - k);
  for (let k = 1; k <= 2; k++) if (utts[c.index + k] && inWindow(c.index + k)) after.push(c.index + k);
  const pieces = splitPieces(u.text).map((p) => p.text);
  return {
    item: {
      id: `b${c.index}`,
      speakers: ['S0', ...ctx.tokens.keys()],
      before: before.map((i): QaContextLine => ({ who: tokenOf(utts[i].speaker), text: utts[i].text })),
      after: after.map((i): QaContextLine => ({ who: tokenOf(utts[i].speaker), text: utts[i].text })),
      pieces,
      check: c.cuts.map((x) => x.at),
    },
    tokens: ctx.tokens,
    prev: ctx.prev,
    next: ctx.next,
    pieces: pieces.length,
  };
}

export async function findSplitSuggestions(
  deps: AppDeps,
  meetingPath: string,
  o: { signal?: { cancelled: boolean } } = {},
): Promise<{ suggestions: SplitSuggestion[]; checked: number; failed: boolean; truncated: boolean; runId: string; modelRejected: QaLogDraft[] }> {
  const { transcript } = await loadMeeting(deps, meetingPath);
  const utts = transcript?.utterances ?? [];
  const all = findQaCandidates(utts);
  const sorted = [...all].sort((a, b) => Number(b.cuts.some((x) => x.strength === 'strong')) - Number(a.cuts.some((x) => x.strength === 'strong')) || a.index - b.index);
  const truncated = sorted.length > QA_SUGGEST.maxBlocks;
  const todo = sorted.slice(0, QA_SUGGEST.maxBlocks);
  const batches: QaCandidate[][] = [];
  for (let i = 0; i < todo.length; i += QA_SUGGEST.batch) batches.push(todo.slice(i, i + QA_SUGGEST.batch));

  const found: SplitSuggestion[] = [];
  const modelRejected: QaLogDraft[] = [];
  const runId = `r${deps.now().getTime().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  let ok = 0;
  let next = 0;
  const model = DEPS_MODEL(deps);
  const worker = async (): Promise<void> => {
    for (;;) {
      if (o.signal?.cancelled) return;
      const at = next++;
      if (at >= batches.length) return;
      const prepared = batches[at].map((c) => ({ c, ...toItem(utts, c) }));
      const res = await confirmQaSplits(deps.llm, { model, items: prepared.map((p) => p.item) });
      if (!res) continue;
      ok += 1;
      for (const p of prepared) {
        const block = res.get(p.item.id) ?? { id: p.item.id, splits: [], reason: '' };
        const s = validate(utts, p.c, p, block, { runId, model });
        if (s) found.push(s);
        const kept = new Set(s?.cuts ?? []);
        const pieces = splitPieces(utts[p.c.index].text);
        for (const cut of p.c.cuts) {
          if (kept.has(cut.at)) continue;
          modelRejected.push({
            type: 'suggestion',
            outcome: 'model-rejected',
            runId,
            meeting: meetingPath,
            blockStart: utts[p.c.index].startSec,
            at: cut.at,
            pieces: pieces.length,
            rules: cut.rules,
            flags: cut.flags,
            cls: cut.strength,
            qChars: cut.qChars,
            aChars: answerChars(pieces, p.c.cuts.map((x) => x.at), cut.at),
            blockChars: utts[p.c.index].text.length,
            model,
            promptVer: QA_PROMPT_VERSION,
          });
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(QA_SUGGEST.workers, batches.length) }, worker));
  found.sort((a, b) => a.index - b.index);
  return { suggestions: found, checked: todo.length, failed: batches.length > 0 && ok === 0, truncated, runId, modelRejected };
}

function validate(
  utts: readonly Utterance[],
  c: QaCandidate,
  p: { tokens: Map<string, string>; prev: string | null; next: string | null; pieces: number },
  block: { splits: { at: number; who: string; confidence: 'high' | 'medium' | 'low' }[]; reason: string },
  run: { runId: string; model: string },
): SplitSuggestion | null {
  const u = utts[c.index];
  const label = u.speaker as string;
  const byAt = new Map<number, { at: number; who: string; confidence: 'high' | 'medium' | 'low' }>();
  for (const s of block.splits) {
    if (!Number.isInteger(s.at) || s.at < 1 || s.at >= p.pieces) continue;
    if (s.confidence === 'low') continue;
    if (!byAt.has(s.at)) byAt.set(s.at, s);
  }
  const pieces = splitPieces(u.text);
  const evidence: CutEvidence[] = [];
  const cuts: number[] = [];
  const speakers: (string | null)[] = [label];
  let conf: 'high' | 'medium' = 'high';
  for (const s of [...byAt.values()].sort((a, b) => a.at - b.at)) {
    let who: string | null;
    let whoKind: QaWhoKind;
    if (s.who === 'S0') {
      who = label;
      whoKind = 'original';
    } else if (s.who === 'new') {
      who = null;
      whoKind = 'new';
    } else {
      const real = p.tokens.get(s.who);
      who = real ?? fallbackSpeaker(p.prev, p.next);
      whoKind = real === undefined ? 'unmappable' : real === p.prev ? 'neighbour-prev' : real === p.next ? 'neighbour-next' : 'other-existing';
    }
    if (who === speakers[speakers.length - 1]) continue; // same voice as the part before: no change
    cuts.push(s.at);
    speakers.push(who);
    const h = c.cuts.find((x) => x.at === s.at);
    const cutConf: 'high' | 'medium' = s.confidence !== 'high' || h?.short ? 'medium' : 'high';
    if (cutConf === 'medium') conf = 'medium';
    evidence.push({
      at: s.at,
      rules: h?.rules ?? [],
      flags: h?.flags ?? [],
      cls: h?.strength ?? 'weak',
      qChars: h?.qChars ?? 0,
      aChars: 0,
      confidence: cutConf,
      whoKind,
    });
  }
  if (cuts.length === 0 || speakers.every((s) => s === label)) return null;
  return {
    index: c.index,
    label,
    startSec: u.startSec,
    text: u.text,
    cuts,
    speakers,
    confidence: conf,
    reason: block.reason.trim(),
    strength: c.cuts.some((x) => x.strength === 'strong' && cuts.includes(x.at)) ? 'strong' : 'weak',
    evidence: evidence.map((e) => ({ ...e, aChars: answerChars(pieces, cuts, e.at) })),
    runId: run.runId,
    pieceCount: pieces.length,
    blockChars: u.text.length,
    model: run.model,
  };
}

/** Characters of the part that starts at piece `at` (up to the next cut of `cuts` or the end of the block). */
function answerChars(pieces: readonly Piece[], cuts: readonly number[], at: number): number {
  const end = [...cuts].filter((c) => c > at).sort((a, b) => a - b)[0] ?? pieces.length;
  return pieces.slice(at, end).reduce((n, p) => n + Array.from(p.text).length, 0);
}

/**
 * Log drafts (no text, no names) for the outcome of a suggestion, one per cut. `preticked` = the review list had the
 * row ticked when it opened; `speakerChanged` = the user ended up with other speakers than proposed;
 * `finalKinds[k]` = kind of the speaker of part k (part 0 = the original block).
 */
export function suggestionDrafts(s: SplitSuggestion, outcome: QaOutcome, meeting: string, o: { preticked: boolean; speakerChanged?: boolean; finalKinds?: QaPartKind[] }): QaLogDraft[] {
  return s.evidence.map((e, k) => {
    const fk = o.finalKinds?.[k + 1];
    return {
      type: 'suggestion' as const,
      outcome,
      runId: s.runId,
      meeting,
      blockStart: s.startSec,
      at: e.at,
      pieces: s.pieceCount,
      rules: e.rules,
      flags: e.flags,
      cls: e.cls,
      qChars: e.qChars,
      aChars: e.aChars,
      blockChars: s.blockChars,
      confidence: e.confidence,
      whoKind: e.whoKind,
      model: s.model,
      promptVer: QA_PROMPT_VERSION,
      preticked: o.preticked,
      ...(outcome === 'applied' ? { speakerChanged: o.speakerChanged === true, ...(fk ? { finalKind: fk } : {}) } : {}),
    };
  });
}
