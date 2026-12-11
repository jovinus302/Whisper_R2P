import type { AudioSegment, LlmClient, SegmentTranscript, Utterance } from '../types';
import { parseSegmentReply } from './parse';
import { SegmentReplyError } from './replyError';
import { postprocessUtterances } from './postprocess';

/**
 * Hints for one segment. Continuity convention: `previous.speakers` holds roster lines of the form
 * `"화자N — one-line description"` (the description is optional, a bare `"화자N"` is fine). `previous.tailUtterances`
 * are the last labelled utterances of the previous segment. Build both with `continuityFrom`.
 */
export interface TranscribeHints {
  model: string;
  language: string;
  glossary?: string[];
  attendees?: string[];
  /** Known mishearings (wrong forms of a real term) from the user's glossary; capped by the caller. */
  misheard?: { right: string; wrong: string[] }[];
  previous?: PreviousHints;
  /** Render per-speaker notes (size, last heard, sample lines) and the next unused label in the prompt. Default false. */
  rosterNotes?: boolean;
  /** Wording of the speaker rules when `previous` is given: 'strict' (default, keep listed labels) or 'preferNew' (new label when unsure). */
  identityRule?: 'strict' | 'preferNew';
  /** Optional extras (not part of the minimal contract). */
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

/** Per-speaker bookkeeping accumulated over earlier segments (see `continuityFrom`). */
export interface SpeakerNote {
  label: string;
  /** Characters spoken so far. */
  chars: number;
  /** Meeting time (global seconds) of the last utterance heard. */
  lastHeardSec: number;
  /** Up to two long utterances, cut for the prompt. */
  samples: string[];
}

export interface PreviousHints {
  tailUtterances: Utterance[];
  speakers: string[];
  notes?: SpeakerNote[];
}

/**
 * Output token limit and request timeout for a clip of `clipSec` seconds. Measured replies need at most about 380
 * completion tokens per minute; the limit leaves about 4x headroom plus 8k for thinking (counted in the output budget), so
 * a repetition loop ends at a bounded cost with finish reason `length`. The timeout is about 5x the slowest request seen
 * (92 s for a 15-minute clip), within 3 to 15 minutes.
 */
export function transcriptionBudget(clipSec: number): { maxTokens: number; timeoutMs: number } {
  const sec = Math.max(0, clipSec);
  return {
    maxTokens: Math.min(65536, 8192 + Math.ceil((sec / 60) * 1600)),
    timeoutMs: Math.round(Math.min(900_000, Math.max(180_000, 120_000 + sec * 400))),
  };
}

/** SegmentTranscript plus the bookkeeping the pipeline needs for the next segment (structurally a SegmentTranscript). */
export interface TranscribedSegment extends SegmentTranscript {
  /** Roster the model reported at the end of this segment: `화자N — description`. */
  roster: string[];
  usage?: { promptTokens: number; completionTokens: number };
  latencyMs: number;
}

const LANGUAGE_NAMES: Record<string, string> = { ko: 'Korean', en: 'English', ja: 'Japanese', zh: 'Chinese' };

const MAX_HINT_TERMS = 300;

/** Trims, drops empties and duplicates (case-insensitive) and caps the list so a huge glossary cannot bloat the prompt. */
function cleanTerms(xs: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of xs ?? []) {
    const t = raw.replace(/\s+/g, ' ').trim();
    const k = t.toLowerCase();
    if (t === '' || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= MAX_HINT_TERMS) break;
  }
  return out;
}

const STRICT_RULE =
  'Speaker rules: the same voice must keep the same label as in the list above. Never renumber existing speakers. ' +
  'Only when you hear a voice that matches none of the listed speakers, give it the next unused number. ' +
  'Never reuse a number for a different voice.';

const PREFER_NEW_RULE =
  'Speaker rules: you cannot hear the earlier parts of the meeting; you know the listed speakers only from the notes and sample lines above and from the repeated first seconds of this clip. ' +
  'Keep a listed label for a voice only when there is evidence it is the same person: it is the voice speaking in the repeated first seconds under that label, or the person clearly continues their own earlier role ' +
  '(they are addressed with the same name or title, continue the topic they presented, or answer what they were asked). ' +
  'A voice that is not clearly one of the listed speakers is a new speaker: give it the next unused label. ' +
  'Never give a new voice the label of a listed speaker just because that speaker is silent in this clip. ' +
  'An extra label can be merged by the user later, a wrongly shared label cannot be undone, so when in doubt use a new label. ' +
  'Within this clip keep exactly one label per voice.';

const mmss = (sec: number) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function noteSuffix(n: SpeakerNote | undefined): string {
  if (!n) return '';
  const parts = [`about ${n.chars} chars so far`, `last heard at ${mmss(n.lastHeardSec)} of the meeting`];
  if (n.samples.length > 0) parts.push(`sample lines: ${n.samples.map((x) => `"${x}"`).join(' / ')}`);
  return ` (${parts.join(', ')})`;
}

/** Highest label number seen in the roster or notes, plus one. */
function nextLabelNumber(prev: PreviousHints): number {
  const num = (label: string) => {
    const n = labelNum(label);
    return n === Number.MAX_SAFE_INTEGER ? 0 : n;
  };
  let max = 0;
  for (const s of prev.speakers) max = Math.max(max, num(labelOf(s)));
  for (const n of prev.notes ?? []) max = Math.max(max, num(n.label));
  return max + 1;
}

/** Builds the transcription prompt. Exported for tests and for the evaluation script. */
export function buildTranscriptionPrompt(hints: Omit<TranscribeHints, 'model'>, leadOverlapSec: number): string {
  const lang = LANGUAGE_NAMES[hints.language] ?? hints.language;
  const L: string[] = [];
  L.push(`Transcribe this ${lang} meeting audio verbatim in ${lang}, with speaker diarization.`);
  L.push('');
  L.push('Output format, one speaker turn per line:');
  L.push('[mm:ss] 화자N: text');
  L.push('- mm:ss is the time the turn starts, counted from the very beginning of THIS audio clip ([00:00] is the first second of the clip).');
  L.push('- Start a new line whenever the speaker changes. Inside a long monologue start a new line with a fresh timestamp about every 30 seconds.');
  L.push('- Label speakers 화자1, 화자2, ... in order of first appearance. One label per distinct voice.');
  L.push('- Keep English words and product names as spoken. Do not translate, summarize, omit or invent anything.');
  L.push('- Output only the transcript lines (no commentary, no markdown).');
  L.push('- If the clip contains no intelligible speech (silence or noise only), output no transcript lines at all (at most the ===ROSTER=== line below); never invent speech or continue it from any notes.');

  const prev = hints.previous;
  if (prev) {
    L.push('');
    if (leadOverlapSec > 0) {
      L.push(
        `This clip is the continuation of a longer meeting. Its first ${Math.round(leadOverlapSec)} seconds repeat the end of the previous part: ` +
          'transcribe them too, they are there so you can recognise the voices that were speaking at that point.',
      );
    } else {
      L.push('This clip is the continuation of a longer meeting.');
    }
    if (prev.speakers.length > 0) {
      L.push('Speakers identified so far (voice/role notes in parentheses are only to help you recognise them):');
      const notes = hints.rosterNotes ? new Map((prev.notes ?? []).map((n) => [n.label, n])) : undefined;
      for (const s of prev.speakers) L.push(`- ${s}${notes ? noteSuffix(notes.get(labelOf(s))) : ''}`);
      if (notes) L.push(`The next unused label is 화자${nextLabelNumber(prev)}.`);
    }
    if (prev.tailUtterances.length > 0) {
      L.push('The last lines of the previous part (the speech at the very end of these lines is what you hear in the first seconds of this clip):');
      for (const u of prev.tailUtterances) L.push(`${u.speaker ?? '화자?'}: ${u.text}`);
    }
    L.push(hints.identityRule === 'preferNew' ? PREFER_NEW_RULE : STRICT_RULE);
  }

  const attendees = cleanTerms(hints.attendees);
  if (attendees.length > 0) {
    L.push('');
    L.push(
      `Meeting attendees: ${attendees.join(', ')}. Keep the 화자N labels (do not write names as labels), ` +
        'but when a spoken name (or a first name, or a name with a title) sounds like one of these, write it exactly ' +
        'like this. Only use these spellings for a name you clearly hear spoken in full or as the same given name; a ' +
        'title alone (e.g. 파트장님, 상무님) or a merely similar-sounding name is not enough: write what you hear. ' +
        'Never add a name where nobody said one.',
    );
  }
  const glossary = cleanTerms(hints.glossary);
  if (glossary.length > 0) {
    L.push('');
    L.push(
      'Glossary of proper nouns, product names, team names and jargon used in this meeting. Whenever you hear one of ' +
        'these terms, including a slightly garbled or differently pronounced version of it, write it exactly like this: ' +
        `${glossary.join(', ')}. Use a glossary spelling only where the audio really contains that term. ` +
        'This list contains no person names; never use it to write a person\'s name.',
    );
  }
  const misheard = (hints.misheard ?? []).filter((m) => m.right.trim() !== '' && m.wrong.length > 0);
  if (misheard.length > 0) {
    L.push('');
    L.push(
      "Known mishearings from this user's earlier meetings (wrong form → real term). When the audio contains such a word, write the real term: " +
        misheard.map((m) => `${m.wrong.join(' / ')} → ${m.right}`).join('; ') +
        '. Use them only where the audio really contains that term.',
    );
  }
  L.push('');
  L.push(
    'For any other word or name you cannot identify with confidence, write it the way it sounds. Never swap it for a ' +
      'different, better-known word that you merely guess was meant, and never invent a name. ' +
      "Never write a person's name unless you clearly hear it in the audio.",
  );

  L.push('');
  L.push('After the last transcript line, add a line containing only ===ROSTER=== and then one line for every speaker heard so far in the whole meeting (including the ones listed above):');
  L.push('화자N — a short description (role, voice, what they talked about)');
  return L.join('\n');
}

/** Transcribes one segment with the given LLM client. */
export async function transcribeSegment(llm: LlmClient, segment: AudioSegment, hints: TranscribeHints): Promise<TranscribedSegment> {
  const prompt = buildTranscriptionPrompt(hints, segment.plan.leadOverlapSec);
  const budget = transcriptionBudget(segment.plan.endSec - segment.plan.startSec + segment.plan.leadOverlapSec);
  const t0 = Date.now();
  const res = await llm.chat({
    model: hints.model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'audio', bytes: segment.bytes, format: 'mp3' },
        ],
      },
    ],
    temperature: hints.temperature,
    maxTokens: hints.maxTokens ?? budget.maxTokens,
    timeoutMs: hints.timeoutMs ?? budget.timeoutMs,
    // two timeouts at most: three timeouts of a long clip would take longer than splitting it (429/5xx/network keep 3 tries)
    maxTimeoutAttempts: 2,
    // a silent clip may come back as an empty string: that is no speech, not a failure
    allowEmpty: true,
  });
  const latencyMs = Date.now() - t0;
  const parsed = parseSegmentReply(res.text);
  // Prose (a refusal, an apology, a description of the audio) is not a transcript: fail the segment so it can be redone
  // instead of storing the sentence as speech. An empty reply or a bare roster trailer is a silent segment, not a failure.
  if (!parsed.structured && res.text.trim() !== '') {
    // No fragment of the reply in the message: it is meeting content and the message reaches the UI and the logs.
    throw new SegmentReplyError(`전사 응답 형식 오류 (segment ${segment.plan.index}): 타임스탬프 없는 응답 (${res.text.trim().length}자)`);
  }
  let utterances = postprocessUtterances(parsed.utterances);
  if (segment.plan.leadOverlapSec <= 0) utterances = dropTailEcho(utterances, hints.previous?.tailUtterances ?? []);
  return {
    index: segment.plan.index,
    utterances,
    rawText: res.text,
    model: hints.model,
    roster: parsed.roster,
    usage: res.usage,
    latencyMs,
    ...(res.finishReason !== undefined ? { finishReason: res.finishReason } : {}),
  };
}

/**
 * Without a repeated lead the first lines of the clip cannot be the end of the previous part, so leading utterances that
 * repeat the continuity tail verbatim are the model echoing the prompt, not new speech.
 */
function dropTailEcho(utterances: Utterance[], tail: Utterance[]): Utterance[] {
  const keys = new Set(tail.map((u) => echoKey(u.text)).filter((k) => k.length >= 6));
  let i = 0;
  while (i < utterances.length && keys.has(echoKey(utterances[i].text))) i++;
  return i === 0 ? utterances : utterances.slice(i);
}
const echoKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

const labelNum = (s: string) => Number(s.match(/\d+/)?.[0] ?? Number.MAX_SAFE_INTEGER);
const labelOf = (line: string) => line.match(/^(\S+?)(?:\s*[—–-]|$)/)?.[1] ?? line;

/**
 * Builds `hints.previous` for the next segment from the segment just transcribed. The roster accumulates: labels
 * from `prior` that the model did not repeat are kept, labels used in utterances but missing from the roster are added.
 * `notes` accumulate per label (chars, last heard in meeting time, two long samples); `offsetSec` is the meeting time of
 * the first second of `prev`'s audio.
 */
export function continuityFrom(
  prev: SegmentTranscript & { roster?: string[] },
  prior?: { speakers: string[]; notes?: SpeakerNote[]; tailUtterances?: Utterance[] },
  tailCount = 6,
  offsetSec = 0,
): PreviousHints {
  const byLabel = new Map<string, string>();
  for (const s of prior?.speakers ?? []) byLabel.set(labelOf(s), s);
  for (const s of prev.roster ?? []) byLabel.set(labelOf(s), s);
  for (const u of prev.utterances) if (u.speaker && !byLabel.has(u.speaker)) byLabel.set(u.speaker, u.speaker);
  const speakers = [...byLabel.entries()].sort((a, b) => labelNum(a[0]) - labelNum(b[0])).map(([, v]) => v);
  // A silent/empty segment keeps the tail of the last segment that had speech.
  const tailUtterances = (prev.utterances.length > 0 ? prev.utterances : (prior?.tailUtterances ?? [])).slice(-tailCount).map((u) => ({ ...u }));

  const notes = new Map<string, SpeakerNote>();
  for (const n of prior?.notes ?? []) notes.set(n.label, { ...n, samples: [...n.samples] });
  const heard = new Map<string, Utterance[]>();
  for (const u of prev.utterances) if (u.speaker) heard.set(u.speaker, [...(heard.get(u.speaker) ?? []), u]);
  for (const [label, us] of heard) {
    const old = notes.get(label);
    const long = us
      .filter((u) => u.text.length >= 15)
      .sort((a, b) => b.text.length - a.text.length)
      .slice(0, 2)
      .map((u) => (u.text.length > 80 ? u.text.slice(0, 80) + '…' : u.text));
    notes.set(label, {
      label,
      chars: (old?.chars ?? 0) + us.reduce((n, u) => n + u.text.length, 0),
      lastHeardSec: offsetSec + Math.max(...us.map((u) => u.startSec)),
      samples: long.length > 0 ? long : (old?.samples ?? []),
    });
  }
  return { tailUtterances, speakers, notes: [...notes.values()].sort((a, b) => labelNum(a.label) - labelNum(b.label)) };
}
