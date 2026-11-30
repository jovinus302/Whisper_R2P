/**
 * Carries speaker names over to a fresh transcription of the same recording. Speaker labels of a new run
 * (`화자1`...) may be numbered differently, so labels are matched by WHEN they speak, not by number.
 */
import type { Transcript } from '../types';
import { SPEAKER_LABEL_RE } from '../vault';

export { sameTranscript } from '../vault';

const MIN_SHARE = 0.6;
const MIN_VOTES = 2;

export interface SpeakerMapping {
  /** New label -> the real name it most probably is. */
  map: Record<string, string>;
  /** Real names in the previous transcript that no new label was mapped to. */
  unmatchedNames: string[];
}

function isRealName(s: string | null): s is string {
  return s !== null && s.trim() !== '' && !SPEAKER_LABEL_RE.test(s.trim());
}

export function inferSpeakerMapping(previous: Transcript, next: Transcript): SpeakerMapping {
  const turns = [...previous.utterances].sort((a, b) => a.startSec - b.startSec);
  const votes = new Map<string, Map<string, number>>();
  const counts = new Map<string, number>();
  const totals = new Map<string, number>();

  const turnAt = (sec: number): number => {
    let lo = 0;
    let hi = turns.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (turns[mid].startSec <= sec) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };

  for (const u of next.utterances) {
    if (u.speaker === null || !SPEAKER_LABEL_RE.test(u.speaker.trim())) continue;
    const label = u.speaker;
    const w = Math.max(1, u.text.length);
    totals.set(label, (totals.get(label) ?? 0) + w);
    const i = turnAt(u.startSec);
    if (i < 0) continue;
    const prev = turns[i].speaker;
    if (prev === null || prev.trim() === '') continue;
    const m = votes.get(label) ?? new Map<string, number>();
    m.set(prev, (m.get(prev) ?? 0) + w);
    votes.set(label, m);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const candidates: Array<{ label: string; name: string; share: number }> = [];
  for (const [label, m] of votes) {
    if ((counts.get(label) ?? 0) < MIN_VOTES) continue;
    let top: string | null = null;
    let topVotes = 0;
    for (const [name, v] of m) {
      if (v > topVotes) {
        top = name;
        topVotes = v;
      }
    }
    const total = totals.get(label) ?? 0;
    if (top === null || total === 0 || !isRealName(top)) continue;
    const share = topVotes / total;
    if (share >= MIN_SHARE) candidates.push({ label, name: top, share });
  }

  // injective: a name goes to the label with the higher share
  candidates.sort((a, b) => b.share - a.share);
  const map: Record<string, string> = {};
  const taken = new Set<string>();
  for (const c of candidates) {
    if (taken.has(c.name)) continue;
    taken.add(c.name);
    map[c.label] = c.name;
  }

  const unmatchedNames: string[] = [];
  for (const u of previous.utterances) {
    if (isRealName(u.speaker) && !taken.has(u.speaker) && !unmatchedNames.includes(u.speaker)) unmatchedNames.push(u.speaker);
  }
  return { map, unmatchedNames };
}
