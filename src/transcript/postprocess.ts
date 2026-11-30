import type { Utterance } from '../types';

/** Well-known Korean ASR hallucinations (silence/noise "captions"). Matched against the whole utterance only. */
const HALLUCINATIONS: RegExp[] = [
  /^(?:영상\s*)?시청해\s*주셔서\s*(?:정말\s*)?감사합니다$/,
  /^끝까지\s*시청해\s*주셔서\s*감사합니다$/,
  /^구독과?\s*좋아요(?:\s*(?:와|랑|도))?\s*(?:알림\s*설정(?:도|까지)?\s*)?(?:부탁\s*드립니다|눌러\s*주세요|부탁해요)$/,
  /^좋아요와?\s*구독\s*(?:부탁\s*드립니다|눌러\s*주세요)$/,
  /^MBC\s*뉴스\s*[가-힣A-Za-z]+\s*입니다$/i,
  /^(?:KBS|SBS|YTN|JTBC)\s*뉴스\s*[가-힣A-Za-z]+\s*입니다$/i,
  /^(?:한글\s*)?자막\s*(?:제공|제작|by).*$/i,
  /^다음\s*영상에서\s*만나요$/,
];

const norm = (s: string) => s.replace(/[.!?,。…~"'“”‘’]+/g, ' ').replace(/\s+/g, ' ').trim();

export function isHallucination(text: string): boolean {
  const t = norm(text);
  return HALLUCINATIONS.some((re) => re.test(t));
}

const tokKey = (t: string) => t.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

/** Collapses a phrase of 1..8 words repeated >= minRepeats times in a row down to a single copy. */
export function collapseRepeatedPhrases(text: string, minRepeats = 3): string {
  let tokens = text.split(/\s+/).filter(Boolean);
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let L = 1; L <= 8; L++) {
      for (let i = 0; i + L * minRepeats <= tokens.length; i++) {
        const key = tokens.slice(i, i + L).map(tokKey);
        if (key.every((k) => k === '')) continue;
        let reps = 1;
        while (i + (reps + 1) * L <= tokens.length && tokens.slice(i + reps * L, i + (reps + 1) * L).every((t, j) => tokKey(t) === key[j])) reps++;
        if (reps >= minRepeats) {
          tokens = [...tokens.slice(0, i + L), ...tokens.slice(i + reps * L)];
          changed = true;
          break outer;
        }
      }
    }
  }
  return tokens.join(' ');
}

export interface PostprocessOptions {
  /** Merge adjacent same-speaker utterances whose start times differ by at most this many seconds. Off by default. */
  mergeGapSec?: number;
}

/**
 * Cleans model output: drops isolated hallucination phrases, collapses runaway repetition (inside an utterance and
 * across consecutive identical utterances of one speaker), and optionally merges tiny same-speaker gaps.
 */
export function postprocessUtterances(utterances: Utterance[], opts: PostprocessOptions = {}): Utterance[] {
  let out: Utterance[] = [];
  for (const u of utterances) {
    if (isHallucination(u.text)) continue;
    const text = collapseRepeatedPhrases(u.text);
    if (!text) continue;
    out.push({ ...u, text });
  }

  // >= 3 identical utterances in a row (same speaker): keep the first.
  const dedup: Utterance[] = [];
  let i = 0;
  while (i < out.length) {
    let j = i + 1;
    while (j < out.length && out[j].speaker === out[i].speaker && tokKey(out[j].text) === tokKey(out[i].text)) j++;
    dedup.push(out[i]);
    if (j - i < 3) for (let k = i + 1; k < j; k++) dedup.push(out[k]);
    i = j;
  }
  out = dedup;

  const gap = opts.mergeGapSec;
  if (gap !== undefined && gap >= 0) {
    const merged: Utterance[] = [];
    for (const u of out) {
      const last = merged[merged.length - 1];
      if (last && last.speaker !== null && last.speaker === u.speaker && u.startSec - last.startSec <= gap) {
        last.text = `${last.text} ${u.text}`;
      } else {
        merged.push({ ...u });
      }
    }
    out = merged;
  }
  return out;
}
