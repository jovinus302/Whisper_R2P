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
  // English "captions" the model emits for silence; matched only when they are the whole utterance.
  /^(?:thanks?|thank you)\s+(?:so much\s+)?for\s+(?:watching|listening)(?:\s+(?:this\s+)?(?:video|everyone|guys))?$/i,
  /^please\s+(?:like\s+and\s+)?subscribe(?:\s+to\s+(?:my|the|our)\s+channel)?$/i,
  /^(?:subtitles?|captions?|transcribed)\s+by\b.*$/i,
  // Echo of the prompt's own format line.
  /^(?:mm\s*ss|화자\s*N|===\s*roster\s*===)$/i,
];

/** A whole utterance that is only a bracketed non-speech note: "[silence]", "(음악)", "[BLANK_AUDIO]", "*박수*". */
const NON_SPEECH_TAG =
  /^[[(（【<*_\s]+(?:no\s+speech|silence|silent|blank[_\s]?audio|music|noise|applause|laughter|inaudible|unintelligible|무음|침묵|음악|잡음|소음|박수|웃음|음성\s*없음|소리\s*없음|들리지\s*않음)[\])）】>*_.\s]*$/i;

const norm = (s: string) => s.replace(/[.!?,。…~"'“”‘’]+/g, ' ').replace(/\s+/g, ' ').trim();

export function isHallucination(text: string): boolean {
  if (NON_SPEECH_TAG.test(text.trim())) return true;
  const t = norm(text);
  return HALLUCINATIONS.some((re) => re.test(t));
}

const tokKey = (t: string) => t.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

/** Longest repeated unit (in words) that is collapsed: a looping sentence can be a few dozen words long. */
const MAX_LOOP_WORDS = 40;

/** Collapses a phrase of 1..40 words repeated >= minRepeats times in a row down to a single copy. */
export function collapseRepeatedPhrases(text: string, minRepeats = 3): string {
  let tokens = text.split(/\s+/).filter(Boolean);
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let L = 1; L <= MAX_LOOP_WORDS; L++) {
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
