/** Pure rule engine of the meeting kind: reviewer titles in speaker and attendee names, in priority order. */
import type { Transcript } from '../types';
import { SPEAKER_LABEL_RE, type KindDecision } from '../vault/model';
import { normalizeForCompare } from '../vault/markdown';
import type { MeetingKindDef } from './model';

export type { KindDecision };

export interface KindEvidence {
  /** Distinct named speakers (labels such as 화자1 and null removed). */
  speakers: string[];
  /** meta.attendees (new run) / frontmatter attendees (backfill). */
  attendees: string[];
  /** Distinct label speakers (화자1 ...) + 1 if any utterance has no speaker. */
  unlabeled: number;
}

function isLabel(name: string): boolean {
  return SPEAKER_LABEL_RE.test(name.trim());
}

export function kindEvidence(transcript: Transcript, attendees: string[]): KindEvidence {
  const named = new Map<string, string>();
  const labels = new Set<string>();
  let anyNull = false;
  for (const u of transcript.utterances) {
    const s = u.speaker === null ? '' : u.speaker.trim();
    if (s === '') {
      anyNull = true;
      continue;
    }
    if (isLabel(s)) labels.add(s);
    else if (!named.has(normalizeForCompare(s))) named.set(normalizeForCompare(s), s);
  }
  return {
    speakers: [...named.values()],
    attendees: attendees.map((a) => a.trim()).filter((a) => a !== '' && !isLabel(a)),
    unlabeled: labels.size + (anyNull ? 1 : 0),
  };
}

/** Evidence from plain name lists (stored notes): `speakers` count as speakers, labels among either list as unlabeled. */
export function kindEvidenceFromNames(speakers: string[], attendees: string[]): KindEvidence {
  const named = new Map<string, string>();
  const labels = new Set<string>();
  for (const raw of speakers) {
    const s = raw.trim();
    if (s === '') continue;
    if (isLabel(s)) labels.add(s);
    else if (!named.has(normalizeForCompare(s))) named.set(normalizeForCompare(s), s);
  }
  const real: string[] = [];
  for (const raw of attendees) {
    const a = raw.trim();
    if (a === '') continue;
    if (isLabel(a)) labels.add(a);
    else real.push(a);
  }
  return { speakers: [...named.values()], attendees: real, unlabeled: labels.size };
}

function nfc(s: string): string {
  return s.normalize('NFC').trim();
}

function stripNim(s: string): string {
  return s.replace(/님$/u, '');
}

/** Does the person name carry the keyword (a title, or a whole person name)? NFC, case-insensitive. */
export function nameHasKeyword(name: string, keyword: string): boolean {
  const kw = nfc(keyword);
  const nm = nfc(name);
  if (kw === '' || nm === '') return false;
  if (/\s/u.test(kw)) {
    const a = normalizeForCompare(nm);
    const k = normalizeForCompare(kw);
    return a === k || stripNim(a) === k || a === stripNim(k);
  }
  const k = kw.toLowerCase();
  for (const raw of nm.split(/\s+/u)) {
    const t = stripNim(raw).toLowerCase();
    if (t === k) return true;
    if (t.endsWith(k) && Array.from(t.slice(0, t.length - k.length)).length >= 2) return true;
  }
  return false;
}

/** Is this name one of the vault owner's own names? */
export function isMe(name: string, me: string[]): boolean {
  const key = normalizeForCompare(name);
  if (key === '') return false;
  const first = nfc(name).split(/\s+/u)[0]?.toLowerCase() ?? '';
  for (const m of me) {
    if (normalizeForCompare(m) === key) return true;
    const f = nfc(m).split(/\s+/u)[0]?.toLowerCase() ?? '';
    if (f !== '' && f === first) return true;
  }
  return false;
}

function squash(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/\s+/gu, '');
}

/** Does the meeting title contain the keyword? NFC, case-insensitive, whitespace ignored. */
export function titleHasKeyword(title: string, keyword: string): boolean {
  const k = squash(keyword);
  return k !== '' && squash(title).includes(k);
}

export function ruleKind(kinds: readonly MeetingKindDef[], ev: KindEvidence, me: string[], title?: string | null): KindDecision {
  const none = (reason: string): KindDecision => ({ kind: null, method: 'none', confidence: null, reason, matchedBy: null });
  if (kinds.length === 0) return none('유형 목록이 비어 있음');
  const all = [...ev.speakers, ...ev.attendees];
  const people: string[] = [];
  const seen = new Set<string>();
  for (const p of all) {
    const k = normalizeForCompare(p);
    if (k === '' || seen.has(k)) continue;
    seen.add(k);
    people.push(p);
  }
  const others = people.filter((p) => !isMe(p, me));
  const speakerKeys = new Set(ev.speakers.map((s) => normalizeForCompare(s)));
  for (const kind of kinds) {
    for (const tk of kind.titleKeywords ?? []) {
      if (title && titleHasKeyword(title, tk)) {
        return { kind: kind.name, method: 'rule', confidence: 'high', reason: `제목에 ‘${tk}’`, matchedBy: tk };
      }
    }
    for (const kw of kind.keywords) {
      for (const p of others) {
        if (!nameHasKeyword(p, kw)) continue;
        const inSpeakers = speakerKeys.has(normalizeForCompare(p));
        return {
          kind: kind.name,
          method: 'rule',
          confidence: inSpeakers ? 'high' : 'medium',
          reason: `${inSpeakers ? '화자' : '참석자'} ‘${p}’`,
          matchedBy: p,
        };
      }
    }
  }
  const fb = kinds.find((k) => k.fallback);
  if (fb && ev.unlabeled === 0 && people.length > 0) {
    return { kind: fb.name, method: 'fallback-rule', confidence: 'medium', reason: '리뷰어 직함이 있는 참석자 없음', matchedBy: null };
  }
  return none('규칙으로 정하지 못함');
}
