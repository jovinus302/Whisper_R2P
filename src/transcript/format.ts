import type { Transcript } from '../types';

const pad = (n: number) => String(n).padStart(2, '0');

/** mm:ss (minutes may exceed 59), used inside prompts and tails. */
export function formatMmSs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

/** hh:mm:ss. */
export function formatHms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Canonical text form: one line per utterance, `[hh:mm:ss] speaker: text` (no speaker: `[hh:mm:ss] text`). */
export function formatTranscript(t: Transcript): string {
  return t.utterances
    .map((u) => (u.speaker ? `[${formatHms(u.startSec)}] ${u.speaker}: ${u.text}` : `[${formatHms(u.startSec)}] ${u.text}`))
    .join('\n');
}

/** Returns a copy with speaker labels replaced via `map` (unknown labels and null speakers are untouched). */
export function renameSpeakers(t: Transcript, map: Record<string, string>): Transcript {
  return {
    ...t,
    utterances: t.utterances.map((u) =>
      u.speaker !== null && Object.prototype.hasOwnProperty.call(map, u.speaker) ? { ...u, speaker: map[u.speaker] } : { ...u },
    ),
    gaps: t.gaps.map((g) => ({ ...g })),
  };
}
