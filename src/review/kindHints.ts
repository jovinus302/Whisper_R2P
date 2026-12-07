/**
 * Role hints for the signal extraction from the meeting-kind rules (src/kinds): which participants carry a reviewer
 * title of the user's kinds list, and which participant is the user. Pure; no model call.
 */
import type { MeetingKindDef } from '../kinds/model';
import { isMe, nameHasKeyword, type KindEvidence } from '../kinds/rules';
import { normalizeForCompare } from '../vault/markdown';

/** A participant whose name carries a title (or is a person) listed for a kind in the kinds note. */
export interface ReviewerHint {
  name: string;
  /** The keyword of the kinds note that matched (a title such as 상무, or a person's name). */
  title: string;
  /** The kind that keyword belongs to. */
  kind: string;
}

/** What the extraction is told about the meeting from the kinds feature; empty = nothing known. */
export interface ReviewKindContext {
  meetingKind: string | null;
  reviewers: ReviewerHint[];
  /** Participants who are the user (names as they appear in the meeting). */
  own: string[];
}

export const MAX_ROLE_HINTS = 12;

export const EMPTY_KIND_CONTEXT: ReviewKindContext = { meetingKind: null, reviewers: [], own: [] };

/**
 * Participants (named speakers, then attendees) matched against the person keywords of every non-fallback kind, in
 * list order (the first matching kind wins for a person). The user's own names never become reviewer hints.
 */
export function reviewKindContext(
  kinds: readonly MeetingKindDef[],
  ev: KindEvidence,
  me: string[],
  meetingKind: string | null,
): ReviewKindContext {
  const people: string[] = [];
  const seen = new Set<string>();
  for (const p of [...ev.speakers, ...ev.attendees]) {
    const k = normalizeForCompare(p);
    if (k === '' || seen.has(k)) continue;
    seen.add(k);
    people.push(p.trim());
  }
  const reviewers: ReviewerHint[] = [];
  const own: string[] = [];
  for (const p of people) {
    if (isMe(p, me)) {
      if (own.length < MAX_ROLE_HINTS) own.push(p);
      continue;
    }
    if (reviewers.length >= MAX_ROLE_HINTS) continue;
    let hit: ReviewerHint | null = null;
    for (const kind of kinds) {
      if (kind.fallback) continue;
      const kw = kind.keywords.find((k) => nameHasKeyword(p, k));
      if (kw !== undefined) {
        hit = { name: p, title: kw, kind: kind.name };
        break;
      }
    }
    if (hit) reviewers.push(hit);
  }
  const mk = meetingKind !== null && meetingKind.trim() !== '' ? meetingKind.trim() : null;
  return { meetingKind: mk, reviewers, own };
}
