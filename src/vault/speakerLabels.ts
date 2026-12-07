import type { Transcript } from '../types';
import { SPEAKER_LABEL_RE } from './model';

/** Distinct speakers (null excluded), in order of appearance. */
export function distinctSpeakers(t: Transcript): string[] {
  const out: string[] = [];
  for (const u of t.utterances) if (u.speaker !== null && !out.includes(u.speaker)) out.push(u.speaker);
  return out;
}

/** Distinct generic labels (화자N / 참석자 N / Speaker N), in order of appearance. */
export function genericSpeakerLabels(t: Transcript): string[] {
  return distinctSpeakers(t).filter((s) => SPEAKER_LABEL_RE.test(s.trim()));
}

/** True when a summary of this transcript would be based on unnamed speakers (2+ speakers, some generic). */
export function summaryNeedsNames(t: Transcript): boolean {
  return distinctSpeakers(t).length >= 2 && genericSpeakerLabels(t).length > 0;
}
