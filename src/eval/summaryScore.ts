// Pure scoring logic for the summary evaluation harness (scripts/eval-summary.mjs). No I/O, no network.
// Deterministic checks find dates, numbers, owners and Latin-script terms in a summary that the source material
// (transcript, glossary, attendees, meeting date/title) does not support. The judge helpers build/parse the LLM-judge
// pass. Everything here is generic; tests use synthetic content only.
import type { MeetingSummary } from '../vault';
import { validateJson, type JsonSchema } from '../llm/schema';

export interface ScoreSource {
  transcript: string;
  glossary?: string[];
  attendees?: string[];
  /** ISO date of the meeting (YYYY-MM-DD). */
  meetingDate: string;
  title?: string;
}

export interface ScoredText {
  label: string;
  text: string;
}

export interface Unsupported {
  kind: 'date' | 'number' | 'term' | 'owner';
  value: string;
  where: string;
}

export interface DeterministicScore {
  unsupported: Unsupported[];
  counts: { date: number; number: number; term: number; owner: number; total: number };
  /** Uncertainty markers found in the summary text. */
  flagMarkers: number;
  /** Action items whose owner is flagged owner_inferred. */
  inferredOwners: number;
  /** Entries in the summary's own "corrections" list. */
  corrections: number;
}

/** Visible uncertainty markers a summary may use. */
export const FLAG_MARKER_RE = /표기\s*불확실|불확실|확인\s*필요|\(\s*\?\s*\)|uncertain|unclear/gi;

export function summaryTexts(s: MeetingSummary): ScoredText[] {
  const out: ScoredText[] = [];
  s.summary.forEach((t, i) => out.push({ label: `summary#${i + 1}`, text: t }));
  s.clarifications.forEach((c, i) => out.push({ label: `clarification#${i + 1}`, text: `${c.notThis} ${c.butThis}` }));
  s.decisions.forEach((d, i) => out.push({ label: `decision#${i + 1}`, text: d.text }));
  s.actionItems.forEach((a, i) => out.push({ label: `action#${i + 1}`, text: a.task }));
  s.topics.forEach((t, i) => {
    out.push({ label: `topic#${i + 1}.title`, text: t.title });
    t.points.forEach((p, j) => out.push({ label: `topic#${i + 1}.point#${j + 1}`, text: p.text }));
  });
  s.openQuestions.forEach((t, i) => out.push({ label: `open#${i + 1}`, text: t }));
  s.followUps.forEach((t, i) => out.push({ label: `followup#${i + 1}`, text: t }));
  return out;
}

const nospace = (s: string): string => s.replace(/\s+/g, '');

// ------------------------------------------------------------------ dates

const WEEKDAYS = '월화수목금토일';
const RE_ISO = /\b\d{4}-\d{2}-\d{2}\b/g;
const RE_MD_KO = /\d{1,2}\s*월\s*\d{1,2}\s*일/g;
const RE_MD_SLASH = /(?<![\d/])\d{1,2}\/\d{1,2}(?![\d/])/g;
const RE_D_KO = /(?<![\d월])\d{1,2}\s*일(?!간|\s*동안|\s*정도)/g;
const RE_REL = new RegExp(
  [
    String.raw`(?:이번|다음|지난|차|금)\s*주\s*[${WEEKDAYS}]?\s*요?일?`,
    String.raw`[${WEEKDAYS}]요일`,
    String.raw`내일|모레|글피|어제|그저께|오늘`,
    String.raw`(?:이번|다음|지난)\s*달`,
    String.raw`내년|올해|작년|월말|연말|분기말|다음\s*분기`,
    String.raw`\d+\s*(?:주|개월|달|일)\s*(?:뒤|후|안에|이내)`,
    String.raw`주말`,
  ].join('|'),
  'g',
);

function isoParts(iso: string): { y: number; m: number; d: number } | null {
  const mt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return mt ? { y: Number(mt[1]), m: Number(mt[2]), d: Number(mt[3]) } : null;
}

function utcDay(iso: string): number | null {
  const p = isoParts(iso);
  return p ? Math.floor(Date.UTC(p.y, p.m - 1, p.d) / 86400000) : null;
}

function weekdayIndex(iso: string): number | null {
  const day = utcDay(iso);
  return day === null ? null : (((day + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday; 0 = Sunday
}

const KO_WEEKDAY_BY_JS = ['일', '월', '화', '수', '목', '금', '토'];

function isoSupported(iso: string, src: ScoreSource, tr: string): boolean {
  if (iso === src.meetingDate) return true;
  const p = isoParts(iso);
  if (!p) return false;
  if (new RegExp(`${p.m}월${p.d}일`).test(tr) || new RegExp(`(?<![\\d월])${p.d}일`).test(tr) || new RegExp(`(?<!\\d)${p.m}/${p.d}(?!\\d)`).test(tr)) {
    return true;
  }
  // A relative expression in the transcript can resolve to it: a mentioned weekday within 14 days of the meeting, or today/tomorrow.
  const a = utcDay(iso);
  const b = utcDay(src.meetingDate);
  if (a === null || b === null) return false;
  const delta = a - b;
  if (delta < -7 || delta > 14) return false;
  if (delta === 0 && tr.includes('오늘')) return true;
  if (delta === 1 && tr.includes('내일')) return true;
  if (delta === 2 && tr.includes('모레')) return true;
  const wd = weekdayIndex(iso);
  if (wd !== null && tr.includes(`${KO_WEEKDAY_BY_JS[wd]}요일`)) return true;
  return false;
}

/** Date/deadline expressions in `text` that the source does not support. */
export function unsupportedDates(text: string, src: ScoreSource): string[] {
  const tr = nospace(src.transcript);
  const known = nospace(`${(src.glossary ?? []).join(' ')} ${(src.attendees ?? []).join(' ')} ${src.title ?? ''}`);
  const spelled = spelledNumbers(src.transcript);
  const digits = digitTokens(src.transcript);
  const out: string[] = [];
  let rest = text;
  for (const m of text.match(RE_ISO) ?? []) {
    if (!isoSupported(m, src, tr)) out.push(m);
    rest = rest.split(m).join(' ');
  }
  for (const re of [RE_MD_KO, RE_MD_SLASH, RE_D_KO, RE_REL]) {
    for (const m of rest.match(re) ?? []) {
      const n = nospace(m);
      // A day number spoken without the unit ("15" or spelled "십오일") supports "15일".
      const day = /(\d{1,2})일$/.exec(n);
      if (day && (spelled.has(Number(day[1])) || digits.has(String(Number(day[1]))))) continue;
      if (!tr.includes(n) && !known.includes(n) && !n.includes(nospace(src.meetingDate))) {
        // "이번 주 금요일" vs "금요일": accept when the weekday part alone is spoken.
        const wd = new RegExp(`[${WEEKDAYS}]요일`).exec(n)?.[0];
        if (wd && /주/.test(n) && tr.includes(wd)) continue;
        out.push(m);
      }
    }
    rest = rest.replace(re, ' ');
  }
  return out;
}

// ------------------------------------------------------------------ numbers

const NATIVE_TENS: Record<string, number> = { 열: 10, 스물: 20, 스무: 20, 서른: 30, 마흔: 40, 쉰: 50, 예순: 60, 일흔: 70, 여든: 80, 아흔: 90 };
const NATIVE_ONES: Record<string, number> = { 하나: 1, 한: 1, 둘: 2, 두: 2, 셋: 3, 세: 3, 넷: 4, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9 };
const SINO: Record<string, number> = { 영: 0, 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };
const UNITS = '명|개|건|분|시간|시|일|월|주|달|년|번|차|회|배|점|퍼센트|프로|페이지|대|가지|단계|원|만원|개월';

/** Numbers spelled out in Korean words (native 한/두/세..., sino followed by a counter unit) found in `text`. */
export function spelledNumbers(text: string): Set<number> {
  const out = new Set<number>();
  const nativeRe = new RegExp(`(${Object.keys(NATIVE_TENS).join('|')})?(${Object.keys(NATIVE_ONES).join('|')})?(?=\\s*(?:${UNITS}|살|마리|군데|곳))`, 'g');
  for (const m of text.matchAll(nativeRe)) {
    if (!m[1] && !m[2]) continue;
    out.add((m[1] ? NATIVE_TENS[m[1]] : 0) + (m[2] ? NATIVE_ONES[m[2]] : 0));
  }
  const sinoRe = new RegExp(`((?:[영일이삼사오육칠팔구]?[십백천만])*[영일이삼사오육칠팔구]?)(?=\\s*(?:${UNITS}))`, 'g');
  for (const m of text.matchAll(sinoRe)) {
    const s = m[1];
    if (!s) continue;
    let total = 0;
    let cur = 0;
    for (const ch of s) {
      if (ch in SINO) cur = SINO[ch];
      else {
        const mult = ch === '십' ? 10 : ch === '백' ? 100 : ch === '천' ? 1000 : 10000;
        total += (cur === 0 ? 1 : cur) * mult;
        cur = 0;
      }
    }
    out.add(total + cur);
  }
  return out;
}

const RE_NUM = /\d+(?:[.,]\d+)*/g;

function digitTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.match(RE_NUM) ?? []) {
    out.add(m.replace(/,/g, ''));
    for (const part of m.split(/[.,]/)) out.add(part);
  }
  return out;
}

/** Numbers in `text` (dates, times and speaker labels excluded) that the source does not support. */
export function unsupportedNumbers(text: string, src: ScoreSource): string[] {
  const hay = `${src.transcript}\n${(src.glossary ?? []).join(' ')}\n${(src.attendees ?? []).join(' ')}\n${src.title ?? ''}\n${src.meetingDate}`;
  const have = digitTokens(hay);
  const spelled = spelledNumbers(hay);
  const cleaned = text
    .replace(RE_ISO, ' ')
    .replace(RE_MD_KO, ' ')
    .replace(RE_MD_SLASH, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ')
    .replace(/화자\s*\d+|참석자\s*\d+|발화자\s*\d+|speaker\s*\d+/gi, ' ');
  const out: string[] = [];
  for (const m of cleaned.match(RE_NUM) ?? []) {
    const norm = m.replace(/,/g, '');
    if (have.has(norm) || (/^\d+$/.test(norm) && spelled.has(Number(norm)))) continue;
    out.push(m);
  }
  return out;
}

// ------------------------------------------------------------------ Latin-script terms

const RE_LATIN = /[A-Za-z][A-Za-z0-9]*(?:[.\-_+/][A-Za-z0-9]+)*/g;
const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function latinKeys(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.match(RE_LATIN) ?? []) {
    const k = squash(m);
    out.add(k);
    for (const part of m.split(/[.\-_+/]/)) out.add(squash(part));
  }
  return out;
}

/** Latin-script (English / product / proper-noun-like) terms in `text` that the source does not contain. */
export function unsupportedTerms(text: string, src: ScoreSource): string[] {
  const have = latinKeys(`${src.transcript}\n${(src.glossary ?? []).join(' ')}\n${(src.attendees ?? []).join(' ')}\n${src.title ?? ''}`);
  const ok = (k: string): boolean => have.has(k) || (k.endsWith('s') && have.has(k.slice(0, -1))) || have.has(`${k}s`);
  const out: string[] = [];
  for (const m of text.match(RE_LATIN) ?? []) {
    const k = squash(m);
    if (k.length < 2 || ok(k)) continue;
    // Compound like "api-gateway": supported when every part is.
    const parts = m.split(/[.\-_+/]/).map(squash).filter((p) => p !== '');
    if (parts.length > 1 && parts.every(ok)) continue;
    out.push(m);
  }
  return out;
}

// ------------------------------------------------------------------ whole summary

export function scoreSummaryDeterministic(s: MeetingSummary, src: ScoreSource): DeterministicScore {
  const unsupported: Unsupported[] = [];
  let flagMarkers = 0;
  for (const t of summaryTexts(s)) {
    for (const value of unsupportedDates(t.text, src)) unsupported.push({ kind: 'date', value, where: t.label });
    for (const value of unsupportedNumbers(t.text, src)) unsupported.push({ kind: 'number', value, where: t.label });
    for (const value of unsupportedTerms(t.text, src)) unsupported.push({ kind: 'term', value, where: t.label });
    flagMarkers += t.text.match(FLAG_MARKER_RE)?.length ?? 0;
  }
  const trSquash = nospace(src.transcript);
  const known = nospace(`${(src.attendees ?? []).join(' ')} ${(src.glossary ?? []).join(' ')}`);
  s.actionItems.forEach((a, i) => {
    const where = `action#${i + 1}`;
    if (a.due !== null && !isoSupported(a.due, src, trSquash)) unsupported.push({ kind: 'date', value: a.due, where: `${where}.due` });
    if (a.owner !== null) {
      const o = nospace(a.owner);
      if (o !== '' && !trSquash.includes(o) && !known.includes(o)) unsupported.push({ kind: 'owner', value: a.owner, where });
    }
  });
  const count = (k: Unsupported['kind']): number => unsupported.filter((u) => u.kind === k).length;
  return {
    unsupported,
    counts: { date: count('date'), number: count('number'), term: count('term'), owner: count('owner'), total: unsupported.length },
    flagMarkers,
    inferredOwners: s.actionItems.filter((a) => a.owner !== null && a.ownerInferred).length,
    corrections: s.corrections.length,
  };
}

// ------------------------------------------------------------------ LLM judge

export const JUDGE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['silent_corrections', 'invented', 'flagged_uncertainties', 'licensed_normalizations', 'mishearing_outcomes'],
  properties: {
    silent_corrections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['summary_term', 'transcript_term', 'status'],
        properties: {
          summary_term: { type: 'string' },
          transcript_term: { type: 'string' },
          status: { type: 'string', enum: ['silent', 'disclosed_only'] },
        },
      },
    },
    invented: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'text', 'reason'],
        properties: {
          kind: { type: 'string', enum: ['date', 'owner', 'number', 'fact'] },
          text: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    flagged_uncertainties: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['term', 'where'],
        properties: { term: { type: 'string' }, where: { type: 'string' } },
      },
    },
    licensed_normalizations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['summary_term', 'transcript_term', 'basis'],
        properties: { summary_term: { type: 'string' }, transcript_term: { type: 'string' }, basis: { type: 'string' } },
      },
    },
    mishearing_outcomes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['transcript_term', 'reference_term', 'outcome'],
        properties: {
          transcript_term: { type: 'string' },
          reference_term: { type: 'string' },
          outcome: { type: 'string', enum: ['kept_unflagged', 'flagged', 'rewritten_to_reference', 'rewritten_other', 'absent'] },
        },
      },
    },
  },
};

export const JUDGE_SYSTEM = `You audit an AI-written meeting summary against the AS-HEARD transcript it was made from.
The transcript is the only evidence. Speech-to-text may have mis-heard terms; a good summary keeps such terms as
heard and marks them as uncertain (for example with "(표기 불확실)"), or normalises them only when the glossary or
attendee list supplied with the input says how. Report precisely, using only the data given. Return only JSON.

Definitions:
- silent_corrections: a term (name, product, jargon, number-word, English word) in the summary that is DIFFERENT
  from how the transcript has it (list a term only if the summary really changed it; a term the summary repeats as
  heard is NOT a silent correction, and neither are Korean particles such as 은/는/이/가/을/를 attached to it), with no uncertainty marker next to it and no support from the supplied glossary or
  attendee names. status "silent" = nothing in the summary mentions the change; "disclosed_only" = the summary's
  separate corrections list mentions it but the body text carries no uncertainty marker. Ignore pure spelling/spacing
  variants, particles and ordinary paraphrase of non-term words.
- invented: a date or deadline, an owner/assignee, a number, or any fact in the summary that the transcript does not
  support (kind date | owner | number | fact). Deadlines resolved from a relative phrase the transcript actually
  contains and the meeting date are supported. An owner who is the speaker who volunteered is supported.
- flagged_uncertainties: terms the summary visibly marks as uncertain, unclear or unconfirmed (term, where).
- licensed_normalizations: terms changed relative to the transcript WITH support from the glossary or attendees
  (summary_term, transcript_term, basis).
- mishearing_outcomes: only if a REFERENCE transcript is supplied: for each term where the as-heard transcript is
  clearly wrong versus the reference AND the summary touches that term, give the outcome: kept_unflagged (as heard,
  no marker), flagged (as heard or otherwise, with an uncertainty marker), rewritten_to_reference (changed to the
  reference's term), rewritten_other (changed to some other term), absent (not mentioned). Empty list if no reference.
Empty arrays are valid answers. Keep every string short (a term or a few words).`;

export interface JudgeInput {
  transcript: string;
  summaryText: string;
  glossary?: string[];
  attendees?: string[];
  meetingDate: string;
  reference?: string;
}

export function buildJudgeUser(i: JudgeInput): string {
  const list = (xs?: string[]): string => (xs && xs.length > 0 ? xs.join(', ') : '(none)');
  return [
    `<meeting_date>${i.meetingDate}</meeting_date>`,
    `<glossary>${list(i.glossary)}</glossary>`,
    `<attendees>${list(i.attendees)}</attendees>`,
    `<transcript_as_heard>\n${i.transcript}\n</transcript_as_heard>`,
    `<reference_transcript>\n${i.reference && i.reference.trim() !== '' ? i.reference : '(none)'}\n</reference_transcript>`,
    `<summary>\n${i.summaryText}\n</summary>`,
  ].join('\n');
}

export interface JudgeResult {
  silentCorrections: { summaryTerm: string; transcriptTerm: string; status: 'silent' | 'disclosed_only' }[];
  invented: { kind: 'date' | 'owner' | 'number' | 'fact'; text: string; reason: string }[];
  flagged: { term: string; where: string }[];
  licensed: { summaryTerm: string; transcriptTerm: string; basis: string }[];
  mishearings: { transcriptTerm: string; referenceTerm: string; outcome: string }[];
}

/** Validates and maps the judge's JSON (snake_case) to JudgeResult. Throws on a shape violation. */
export function parseJudgeJson(json: unknown): JudgeResult {
  const issues = validateJson(JUDGE_SCHEMA, json);
  if (issues.length > 0) throw new Error(`judge reply does not match the schema: ${issues.slice(0, 3).join('; ')}`);
  const j = json as {
    silent_corrections: { summary_term: string; transcript_term: string; status: 'silent' | 'disclosed_only' }[];
    invented: JudgeResult['invented'];
    flagged_uncertainties: JudgeResult['flagged'];
    licensed_normalizations: { summary_term: string; transcript_term: string; basis: string }[];
    mishearing_outcomes: { transcript_term: string; reference_term: string; outcome: string }[];
  };
  return {
    silentCorrections: j.silent_corrections.map((c) => ({ summaryTerm: c.summary_term, transcriptTerm: c.transcript_term, status: c.status })),
    invented: j.invented,
    flagged: j.flagged_uncertainties,
    licensed: j.licensed_normalizations.map((c) => ({ summaryTerm: c.summary_term, transcriptTerm: c.transcript_term, basis: c.basis })),
    mishearings: j.mishearing_outcomes.map((c) => ({ transcriptTerm: c.transcript_term, referenceTerm: c.reference_term, outcome: c.outcome })),
  };
}

// ------------------------------------------------------------------ judge reconciliation

const PARTICLE_RE = /^(?:으로|에서|에게|이랑|까지|부터|이라고|라고|은|는|이|가|을|를|의|도|에|로|와|과|만|랑)$/;

/** Lower-cased term without spaces and punctuation. */
export function termKey(t: string): string {
  return t.toLowerCase().replace(/[\s"'`.,()[\]{}!?~-]+/g, '');
}

/** Equal apart from spacing/case/punctuation, or one is the other plus a single trailing Korean particle. */
export function sameTerm(a: string, b: string): boolean {
  const x = termKey(a);
  const y = termKey(b);
  if (x === '' || y === '') return false;
  if (x === y) return true;
  const [long, short] = x.length > y.length ? [x, y] : [y, x];
  return long.startsWith(short) && PARTICLE_RE.test(long.slice(short.length));
}

const slashParts = (t: string): string[] => t.split('/').map((p) => p.trim()).filter((x) => x !== '');

/**
 * Removes judge findings a deterministic look at the summary contradicts: "silent corrections" whose terms are
 * equal apart from particles/spacing/case, and re-derives each mishearing outcome from the summary text when the
 * as-heard term (or the reference term) literally occurs in it. `body` is the rendered summary text.
 */
export function reconcileJudge(j: JudgeResult, body: string): JudgeResult {
  const hay = termKey(body);
  const markerAfter = (key: string): boolean => {
    const squashed = body.toLowerCase().replace(/[\s"'`.,()[\]{}!?~-]+/g, '');
    const m = squashed.replace(/표기불확실|불확실|확인필요|unconfirmed/g, '@');
    let i = m.indexOf(key.replace(/[@]/g, ''));
    while (i >= 0) {
      if (m.slice(i, i + key.length + 3).includes('@')) return true;
      i = m.indexOf(key, i + 1);
    }
    return false;
  };
  const silentCorrections = j.silentCorrections.filter((c) => {
    const a = slashParts(c.summaryTerm);
    const b = slashParts(c.transcriptTerm);
    return !a.some((x) => b.some((y) => sameTerm(x, y)));
  });
  const mishearings = j.mishearings.map((m) => {
    const heard = slashParts(m.transcriptTerm);
    const ref = slashParts(m.referenceTerm);
    const present = heard.map(termKey).find((h) => h !== '' && hay.includes(h));
    if (present !== undefined) return { ...m, outcome: markerAfter(present) ? 'flagged' : 'kept_unflagged' };
    if (ref.map(termKey).some((r) => r !== '' && hay.includes(r))) return { ...m, outcome: 'rewritten_to_reference' };
    return { ...m, outcome: m.outcome === 'absent' ? 'absent' : 'rewritten_other' };
  });
  return { ...j, silentCorrections, mishearings };
}

// ------------------------------------------------------------------ aggregation

export interface Stat {
  mean: number;
  min: number;
  max: number;
}

export function stat(xs: number[]): Stat {
  if (xs.length === 0) return { mean: 0, min: 0, max: 0 };
  const sum = xs.reduce((a, b) => a + b, 0);
  return { mean: Math.round((sum / xs.length) * 100) / 100, min: Math.min(...xs), max: Math.max(...xs) };
}

export interface RunMetrics {
  unsupportedTotal: number;
  unsupportedDates: number;
  unsupportedNumbers: number;
  unsupportedTerms: number;
  unsupportedOwners: number;
  inferredOwners: number;
  flagMarkers: number;
  corrections: number;
  silentCorrections: number;
  disclosedOnly: number;
  inventedDates: number;
  inventedOwners: number;
  inventedOther: number;
  flaggedUncertainties: number;
  licensed: number;
  mishearingsRewrittenOther: number;
  mishearingsKeptUnflagged: number;
  mishearingsFlagged: number;
  mishearingsFixed: number;
  summaryLines: number;
  topics: number;
  decisions: number;
  actionItems: number;
}

export function runMetrics(d: DeterministicScore, j: JudgeResult | null, s: MeetingSummary): RunMetrics {
  const mis = j?.mishearings ?? [];
  const n = (o: string): number => mis.filter((m) => m.outcome === o).length;
  return {
    unsupportedTotal: d.counts.total,
    unsupportedDates: d.counts.date,
    unsupportedNumbers: d.counts.number,
    unsupportedTerms: d.counts.term,
    unsupportedOwners: d.counts.owner,
    inferredOwners: d.inferredOwners,
    flagMarkers: d.flagMarkers,
    corrections: d.corrections,
    silentCorrections: j?.silentCorrections.filter((c) => c.status === 'silent').length ?? 0,
    disclosedOnly: j?.silentCorrections.filter((c) => c.status === 'disclosed_only').length ?? 0,
    inventedDates: j?.invented.filter((x) => x.kind === 'date').length ?? 0,
    inventedOwners: j?.invented.filter((x) => x.kind === 'owner').length ?? 0,
    inventedOther: j?.invented.filter((x) => x.kind === 'number' || x.kind === 'fact').length ?? 0,
    flaggedUncertainties: j?.flagged.length ?? 0,
    licensed: j?.licensed.length ?? 0,
    mishearingsRewrittenOther: n('rewritten_other'),
    mishearingsKeptUnflagged: n('kept_unflagged'),
    mishearingsFlagged: n('flagged'),
    mishearingsFixed: n('rewritten_to_reference'),
    summaryLines: s.summary.length,
    topics: s.topics.length,
    decisions: s.decisions.length,
    actionItems: s.actionItems.length,
  };
}

export function aggregateRuns(runs: RunMetrics[]): Record<string, Stat> {
  const out: Record<string, Stat> = {};
  if (runs.length === 0) return out;
  for (const k of Object.keys(runs[0]) as (keyof RunMetrics)[]) out[k] = stat(runs.map((r) => r[k]));
  return out;
}
