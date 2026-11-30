import type { AudioSegment, LlmClient, SegmentTranscript, Utterance } from '../types';
import { parseSegmentReply } from './parse';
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
  previous?: { tailUtterances: Utterance[]; speakers: string[] };
  /** Optional extras (not part of the minimal contract). */
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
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
      for (const s of prev.speakers) L.push(`- ${s}`);
    }
    if (prev.tailUtterances.length > 0) {
      L.push('The last lines of the previous part (the speech at the very end of these lines is what you hear in the first seconds of this clip):');
      for (const u of prev.tailUtterances) L.push(`${u.speaker ?? '화자?'}: ${u.text}`);
    }
    L.push(
      'Speaker rules: the same voice must keep the same label as in the list above. Never renumber existing speakers. ' +
        'Only when you hear a voice that matches none of the listed speakers, give it the next unused number. ' +
        'Never reuse a number for a different voice.',
    );
  }

  const attendees = cleanTerms(hints.attendees);
  if (attendees.length > 0) {
    L.push('');
    L.push(
      `Meeting attendees: ${attendees.join(', ')}. Keep the 화자N labels (do not write names as labels), ` +
        'but when a spoken name (or a first name, or a name with a title) sounds like one of these, write it exactly ' +
        'like this. Only use these spellings for names you actually hear; do not add a listed name where nobody said it.',
    );
  }
  const glossary = cleanTerms(hints.glossary);
  if (glossary.length > 0) {
    L.push('');
    L.push(
      'Glossary of proper nouns, product names, team names and jargon used in this meeting. Whenever you hear one of ' +
        'these terms, including a slightly garbled or differently pronounced version of it, write it exactly like this: ' +
        `${glossary.join(', ')}. Use a glossary spelling only where the audio really contains that term.`,
    );
  }
  L.push('');
  L.push(
    'For any other word or name you cannot identify with confidence, write it the way it sounds. Never swap it for a ' +
      'different, better-known word that you merely guess was meant, and never invent a name.',
  );

  L.push('');
  L.push('After the last transcript line, add a line containing only ===ROSTER=== and then one line for every speaker heard so far in the whole meeting (including the ones listed above):');
  L.push('화자N — a short description (role, voice, what they talked about)');
  return L.join('\n');
}

/** Transcribes one segment with the given LLM client. */
export async function transcribeSegment(llm: LlmClient, segment: AudioSegment, hints: TranscribeHints): Promise<TranscribedSegment> {
  const prompt = buildTranscriptionPrompt(hints, segment.plan.leadOverlapSec);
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
    maxTokens: hints.maxTokens,
    timeoutMs: hints.timeoutMs,
  });
  const latencyMs = Date.now() - t0;
  const parsed = parseSegmentReply(res.text);
  const utterances = postprocessUtterances(parsed.utterances);
  return {
    index: segment.plan.index,
    utterances,
    rawText: res.text,
    model: hints.model,
    roster: parsed.roster,
    usage: res.usage,
    latencyMs,
  };
}

const labelNum = (s: string) => Number(s.match(/\d+/)?.[0] ?? Number.MAX_SAFE_INTEGER);
const labelOf = (line: string) => line.match(/^(\S+?)(?:\s*[—–-]|$)/)?.[1] ?? line;

/**
 * Builds `hints.previous` for the next segment from the segment just transcribed. The roster accumulates: labels
 * from `prior` that the model did not repeat are kept, labels used in utterances but missing from the roster are added.
 */
export function continuityFrom(
  prev: SegmentTranscript & { roster?: string[] },
  prior?: { speakers: string[] },
  tailCount = 6,
): { tailUtterances: Utterance[]; speakers: string[] } {
  const byLabel = new Map<string, string>();
  for (const s of prior?.speakers ?? []) byLabel.set(labelOf(s), s);
  for (const s of prev.roster ?? []) byLabel.set(labelOf(s), s);
  for (const u of prev.utterances) if (u.speaker && !byLabel.has(u.speaker)) byLabel.set(u.speaker, u.speaker);
  const speakers = [...byLabel.entries()].sort((a, b) => labelNum(a[0]) - labelNum(b[0])).map(([, v]) => v);
  const tailUtterances = prev.utterances.slice(-tailCount).map((u) => ({ ...u }));
  return { tailUtterances, speakers };
}
