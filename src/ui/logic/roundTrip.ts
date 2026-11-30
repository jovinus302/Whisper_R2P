import type { ClipboardKind } from '../../vault';

export interface PendingRoundTrip {
  meetingPath: string;
  kind: ClipboardKind['kind'] | 'selection';
  request: string;
  copiedAt: number;
  hash: string;
  head: string;
  chars: number;
}

export const REQUEST_PRESETS: readonly { label: string; text: string }[] = [
  { label: '빠진 결정·액션 찾기', text: '이 회의에서 정리본에 빠진 결정이나 액션 아이템이 있는지 찾아줘.' },
  { label: '다음 회의 준비', text: '다음 회의 전에 확인하거나 준비할 것을 정리해줘.' },
  { label: '쉽게 다시 요약', text: '회의에 없던 사람도 이해할 수 있게 핵심만 다시 요약해줘.' },
  { label: '위험·모순 점검', text: '이 회의 내용에서 위험 요소나 서로 맞지 않는 부분을 짚어줘.' },
];

const HEAD_CHARS = 200;
const MAX_ENTRIES = 20;
export const DEFAULT_MAX_AGE_MS = 24 * 3600_000;

function normalize(s: string): string {
  return s.replace(/\r\n/g, '\n').trim();
}

/** The request on top, a separator line, then the meeting text. An empty request leaves the text unchanged. */
export function composePrompt(meetingText: string, request: string): string {
  const r = request.trim();
  return r === '' ? meetingText : `${r}\n\n---\n\n${meetingText}`;
}

/** djb2 over the normalized text, hex. */
export function hashText(s: string): string {
  let h = 5381;
  const t = normalize(s);
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

export function makePending(meetingPath: string, kind: PendingRoundTrip['kind'], request: string, copied: string, now: number): PendingRoundTrip {
  return { meetingPath, kind, request, copiedAt: now, hash: hashText(copied), head: normalize(copied).slice(0, HEAD_CHARS), chars: copied.length };
}

/** True when the clipboard still holds what we copied (same hash, or it starts with the stored head). */
export function isOwnPrompt(clip: string, pending: PendingRoundTrip | null): boolean {
  if (!pending) return false;
  if (hashText(clip) === pending.hash) return true;
  return pending.head.length >= 20 && normalize(clip).startsWith(pending.head);
}

export function pendingFor(list: PendingRoundTrip[], meetingPath: string, now: number, maxAgeMs = DEFAULT_MAX_AGE_MS): PendingRoundTrip | null {
  let best: PendingRoundTrip | null = null;
  for (const p of list) {
    if (p.meetingPath !== meetingPath || now - p.copiedAt > maxAgeMs) continue;
    if (!best || p.copiedAt > best.copiedAt) best = p;
  }
  return best;
}

/** Keeps the newest 20 entries, one per meeting. */
export function upsertPending(list: PendingRoundTrip[], entry: PendingRoundTrip): PendingRoundTrip[] {
  return [entry, ...list.filter((p) => p.meetingPath !== entry.meetingPath)].sort((a, b) => b.copiedAt - a.copiedAt).slice(0, MAX_ENTRIES);
}

export function clearPending(list: PendingRoundTrip[], meetingPath: string): PendingRoundTrip[] {
  return list.filter((p) => p.meetingPath !== meetingPath);
}

// ---------------------------------------------------------------- what to send

export type SendKindId = 'summary' | 'summary+context' | 'transcript' | 'selection';

export interface SendKindOption {
  id: SendKindId;
  label: string;
  /** Short explanation under the label. */
  desc: string;
}

/** The kinds offered for a meeting, in display order. */
export function sendKinds(o: { hasProject: boolean; hasTranscript: boolean; selectionCount: number }): SendKindOption[] {
  const out: SendKindOption[] = [{ id: 'summary', label: '정리본', desc: '요약, 결정, 할 일' }];
  if (o.hasProject) out.push({ id: 'summary+context', label: '정리본 + 프로젝트 맥락', desc: '프로젝트의 현재 상태와 열린 액션 포함' });
  if (o.hasTranscript) out.push({ id: 'transcript', label: '전사 전문', desc: '길 수 있습니다' });
  if (o.selectionCount > 0) out.push({ id: 'selection', label: `선택한 발언 ${o.selectionCount}개`, desc: '전사 탭에서 고른 발언만' });
  return out;
}

export function isTooLong(chars: number, maxPromptChars: number): boolean {
  return maxPromptChars > 0 && chars > maxPromptChars;
}

export const TOO_LONG_HINT = '내용이 길어 ChatGPT가 앞부분만 읽을 수 있습니다. 정리본이나 선택한 발언을 보내 보세요.';

export function formatChars(n: number): string {
  return `${n.toLocaleString('en-US')}자`;
}

export function minutesAgo(copiedAt: number, now: number): number {
  return Math.max(0, Math.round((now - copiedAt) / 60000));
}
