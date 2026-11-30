/**
 * Speaker reconciliation across segments using audio clips.
 *
 * Each segment is transcribed without hearing the earlier ones, so a voice that only speaks in one segment can get
 * another speaker's label (a wrong merge) or the same person can get a new label (a split). Here one extra request
 * plays a few short clips per (segment, label) "unit" and asks the model to group the units by voice; labels are then
 * rewritten deterministically (`relabelFromGroups`). Uncertain pairs stay separate: a split can be merged by the user,
 * a wrong merge cannot be undone.
 */
import { clipItem, readSegment } from '../audio';
import type { AudioInfo, AudioSource, ChatPart, LlmClient, SegmentPlan, SegmentPlanItem, SegmentTranscript } from '../types';

export interface CollectOptions {
  /** Max units sent (largest by characters are kept). */
  maxUnits?: number;
  /** Max clips per unit. */
  maxClips?: number;
  /** Clip length cap in seconds. */
  clipSec?: number;
  /** Minimum useful clip length in seconds. */
  minClipSec?: number;
  /** Units with fewer characters are left out and keep their labels. */
  minUnitChars?: number;
}

export interface IdentityClip {
  /** Global time range in seconds. */
  startSec: number;
  endSec: number;
}

/** One (segment, label) pair, the label as the transcriber gave it within that segment. */
export interface IdentityUnit {
  id: string;
  segment: number;
  label: string;
  chars: number;
  /** Global start of the first utterance of the unit (after the lead region). */
  firstSec: number;
  clips: IdentityClip[];
}

export interface IdentityGroup {
  units: string[];
  confident: boolean;
}

const DEFAULTS = { maxUnits: 24, maxClips: 2, clipSec: 8, minClipSec: 3, minUnitChars: 30 };
const MIN_CLIP_GAP_SEC = 30;

function planItem(plan: SegmentPlan, index: number): SegmentPlanItem | undefined {
  return plan.items.find((i) => i.index === index);
}

/** Builds the units of a job and picks the clips of each. Units without a usable clip or too short are left out. */
export function collectUnits(parts: SegmentTranscript[], plan: SegmentPlan, opts: CollectOptions = {}): IdentityUnit[] {
  const o = { ...DEFAULTS, ...opts };
  const all: IdentityUnit[] = [];
  const sorted = [...parts].sort((a, b) => a.index - b.index);
  for (const part of sorted) {
    const item = planItem(plan, part.index);
    if (!item) continue;
    const offset = item.startSec - item.leadOverlapSec;
    const starts = part.utterances.map((u) => offset + u.startSec);
    const byLabel = new Map<string, number[]>();
    part.utterances.forEach((u, i) => {
      if (!u.speaker) return;
      const l = byLabel.get(u.speaker);
      if (l) l.push(i);
      else byLabel.set(u.speaker, [i]);
    });
    for (const [label, idxs] of byLabel) {
      const chars = idxs.reduce((n, i) => n + part.utterances[i].text.length, 0);
      if (chars < o.minUnitChars) continue;
      const cands: Array<{ clip: IdentityClip; len: number }> = [];
      let firstSec = Infinity;
      for (const i of idxs) {
        const start = starts[i];
        if (start < item.startSec) continue; // the lead region repeats the previous segment
        firstSec = Math.min(firstSec, start);
        const end = i + 1 < starts.length ? Math.max(starts[i + 1], start) : item.endSec;
        if (end - start < o.minClipSec + 2) continue;
        const cs = start + 1;
        const ce = Math.min(end - 1, cs + o.clipSec);
        if (ce - cs < o.minClipSec) continue;
        cands.push({ clip: { startSec: cs, endSec: ce }, len: part.utterances[i].text.length });
      }
      if (cands.length === 0) continue;
      cands.sort((a, b) => b.len - a.len || a.clip.startSec - b.clip.startSec);
      const picked: IdentityClip[] = [];
      for (const c of cands) {
        if (picked.length >= o.maxClips) break;
        if (picked.every((p) => Math.abs(p.startSec - c.clip.startSec) > MIN_CLIP_GAP_SEC)) picked.push(c.clip);
      }
      for (const c of cands) {
        if (picked.length >= o.maxClips) break;
        if (!picked.includes(c.clip)) picked.push(c.clip);
      }
      picked.sort((a, b) => a.startSec - b.startSec);
      all.push({ id: '', segment: part.index, label, chars, firstSec, clips: picked });
    }
  }
  const kept = all.length > o.maxUnits ? [...all].sort((a, b) => b.chars - a.chars).slice(0, o.maxUnits) : all;
  kept.sort((a, b) => a.segment - b.segment || a.firstSec - b.firstSec);
  kept.forEach((u, i) => (u.id = `U${i + 1}`));
  return kept;
}

export const IDENTITY_SCHEMA = {
  name: 'speaker_groups',
  schema: {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        items: {
          type: 'object',
          properties: { units: { type: 'array', items: { type: 'string' } }, confident: { type: 'boolean' } },
          required: ['units', 'confident'],
        },
      },
    },
    required: ['groups'],
  },
};

export function buildIdentityPrompt(): string {
  return [
    'You will hear short audio clips from one meeting recording. Each clip is introduced by a line "Clip Ck — unit Uj, part P".',
    'An automatic transcriber labelled all clips of one unit as one speaker within one part of the meeting; units from different parts may or may not be the same person.',
    'Group the units by voice: units spoken by the same person go in the same group.',
    'Judge only by the voice (timbre, pitch, accent, speaking style), not by what is said.',
    'Units from the same part were judged different by the transcriber; put them together only if you are certain.',
    'If you are not sure two units are the same person, keep them in separate groups.',
    'Output only JSON: {"groups":[{"units":["U1","U4"],"confident":true}]} listing every unit exactly once.',
  ].join('\n');
}

/** Tolerant parse of the grouping reply. Missing units become singletons; unknown ids are ignored; a duplicate keeps its first group; unconfident multi-unit groups are split. */
export function parseIdentityReply(text: string, units: IdentityUnit[]): IdentityGroup[] {
  const known = new Set(units.map((u) => u.id));
  let raw: unknown = null;
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  const stripped = text.replace(/```[a-zA-Z]*\s*/g, '').trim();
  raw = tryParse(stripped);
  if (raw === null) {
    const a = stripped.indexOf('{');
    const b = stripped.lastIndexOf('}');
    if (a >= 0 && b > a) raw = tryParse(stripped.slice(a, b + 1));
  }
  const groups: IdentityGroup[] = [];
  const seen = new Set<string>();
  const list = (raw as { groups?: unknown } | null)?.groups;
  if (Array.isArray(list)) {
    for (const g of list) {
      const ids = Array.isArray((g as { units?: unknown })?.units) ? ((g as { units: unknown[] }).units as unknown[]) : [];
      const mine: string[] = [];
      for (const id of ids) {
        if (typeof id !== 'string' || !known.has(id) || seen.has(id)) continue;
        seen.add(id);
        mine.push(id);
      }
      if (mine.length === 0) continue;
      const confident = (g as { confident?: unknown }).confident !== false;
      if (!confident && mine.length > 1) for (const id of mine) groups.push({ units: [id], confident: true });
      else groups.push({ units: mine, confident });
    }
  }
  for (const u of units) if (!seen.has(u.id)) groups.push({ units: [u.id], confident: true });
  return groups;
}

const labelNumber = (s: string): number => {
  const m = s.match(/\d+/);
  return m ? Number(m[0]) : 0;
};

/**
 * Pure, deterministic relabelling. Groups are ordered by their earliest unit; a group takes the label of its earliest
 * unit unless an earlier group already took it, in which case it gets the next unused `화자N`. All utterances of a unit
 * (including its lead region) get the group's label. Returns new parts (inputs untouched) and the (segment, old) -> new map.
 */
export function relabelFromGroups(
  parts: SegmentTranscript[],
  units: IdentityUnit[],
  groups: IdentityGroup[],
): { parts: SegmentTranscript[]; map: Array<{ unit: string; segment: number; from: string; to: string }> } {
  const byId = new Map(units.map((u) => [u.id, u]));
  const order = groups
    .map((g) => g.units.map((id) => byId.get(id)).filter((u): u is IdentityUnit => !!u))
    .filter((us) => us.length > 0)
    .map((us) => [...us].sort((a, b) => a.segment - b.segment || a.firstSec - b.firstSec))
    .sort((a, b) => a[0].segment - b[0].segment || a[0].firstSec - b[0].firstSec || a[0].id.localeCompare(b[0].id));

  let maxNum = 0;
  for (const p of parts) for (const u of p.utterances) if (u.speaker) maxNum = Math.max(maxNum, labelNumber(u.speaker));
  const taken = new Set<string>();
  const newLabel = new Map<string, string>();
  for (const us of order) {
    let label = us[0].label;
    if (taken.has(label)) label = `화자${++maxNum}`;
    taken.add(label);
    for (const u of us) newLabel.set(u.id, label);
  }

  const lookup = new Map<string, IdentityUnit>();
  for (const u of units) lookup.set(`${u.segment}\u0000${u.label}`, u);
  const map: Array<{ unit: string; segment: number; from: string; to: string }> = [];
  for (const u of units) {
    const to = newLabel.get(u.id);
    if (to && to !== u.label) map.push({ unit: u.id, segment: u.segment, from: u.label, to });
  }
  const out = parts.map((p) => ({
    ...p,
    utterances: p.utterances.map((u) => {
      if (!u.speaker) return { ...u };
      const unit = lookup.get(`${p.index}\u0000${u.speaker}`);
      const to = unit ? newLabel.get(unit.id) : undefined;
      return to ? { ...u, speaker: to } : { ...u };
    }),
  }));
  return { parts: out, map };
}

export interface ReconcileResult {
  parts: SegmentTranscript[];
  units: IdentityUnit[];
  groups: IdentityGroup[];
  map: Array<{ unit: string; segment: number; from: string; to: string }>;
  latencyMs: number;
  usage?: { promptTokens: number; completionTokens: number };
}

/**
 * One extra request: plays the clips of every unit and relabels the parts from the model's voice grouping.
 * Throws on request failure (callers keep the original parts). With fewer than two units nothing is requested.
 */
export async function reconcileSpeakers(
  llm: LlmClient,
  source: AudioSource,
  info: AudioInfo,
  plan: SegmentPlan,
  parts: SegmentTranscript[],
  model: string,
  opts: CollectOptions & { timeoutMs?: number } = {},
): Promise<ReconcileResult> {
  const units = collectUnits(parts, plan, opts);
  if (units.length < 2) return { parts, units, groups: units.map((u) => ({ units: [u.id], confident: true })), map: [], latencyMs: 0 };
  const content: ChatPart[] = [{ type: 'text', text: buildIdentityPrompt() }];
  let k = 0;
  for (const u of units) {
    for (const c of u.clips) {
      k++;
      content.push({ type: 'text', text: `Clip C${k} — unit ${u.id}, part ${u.segment + 1}` });
      const seg = await readSegment(source, info, clipItem(info, c.startSec, c.endSec));
      content.push({ type: 'audio', bytes: seg.bytes, format: 'mp3' });
    }
  }
  const t0 = Date.now();
  const res = await llm.chat({
    model,
    messages: [{ role: 'user', content }],
    jsonSchema: IDENTITY_SCHEMA,
    timeoutMs: opts.timeoutMs,
  });
  const latencyMs = Date.now() - t0;
  const groups = parseIdentityReply(res.text, units);
  const relabelled = relabelFromGroups(parts, units, groups);
  return { parts: relabelled.parts, units, groups, map: relabelled.map, latencyMs, usage: res.usage };
}
