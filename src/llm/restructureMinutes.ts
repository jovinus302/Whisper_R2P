import type { LlmClient } from '../types';
import type { MeetingSummary, SummarizeResult } from '../vault';
import { LlmCallError, SPEAKER_LABEL_RE, minutesText, normalizeForCompare } from '../vault';
import { buildMinutesSystem, buildMinutesUser } from './prompts/minutes';
import { SUMMARY_SCHEMA, SUMMARY_VALIDATION_SCHEMA } from './prompts/summarize';
import { callStructured } from './structured';
import { cleanMeetingTitle } from './meetingTitle';
import { MIN_SUMMARIZABLE_CHARS, mapKindGuess, mapSummaryJson, transcriptChars, type SummarizeInput } from './summarize';

/** Longest minutes text sent to the model in one call. */
export const MAX_MINUTES_CHARS = 120_000;

const ROLE_WORDS = [
  '소장', '원장', '대표', '사장', '부사장', '전무', '상무', '이사', '본부장', '실장', '센터장', '그룹장', '팀장', '파트장', '부장', '차장',
  '과장', '책임', '선임', '수석', '리더', '리뷰어', '위원', '위원장', '담당', '담당자', 'PM', 'PO', 'TL', 'VP', 'CTO', 'CEO', 'CPO', 'COO', 'CFO',
];

/** A role/title/abbreviation alone, not a personal name: 2-5 Latin capitals (TL, VP), or one of ROLE_WORDS, optionally with 님. */
export function isRoleOnly(v: string): boolean {
  const t = v.trim().replace(/님$/, '').trim();
  return /^[A-Z]{2,5}$/.test(t) || ROLE_WORDS.includes(t);
}

const ATTENDEE_LABEL_RE = /^[\s>*#-]*(?:\*\*)?(참석자|참석|참여자|참가자|attendees?|participants?)(?:\*\*)?\s*[:：]\s*(.*)$/i;

/** Text of explicit attendee lines: the remainder after the label, or (label with nothing after it) the following bullet lines up to a blank line or heading. */
export function attendeeLines(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ATTENDEE_LABEL_RE.exec(lines[i]);
    if (!m) continue;
    const rest = m[2].replace(/\*\*/g, '').trim();
    if (rest !== '') {
      out.push(rest);
      continue;
    }
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === '' || /^\s*#/.test(l)) break;
      if (!/^\s*(?:[-*•]|\d+[.)])\s*/.test(l)) break;
      out.push(l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim());
    }
  }
  return out.join('\n');
}

/**
 * The model's summary of minutes, made faithful by code (pure): no timestamps, no corrections, a person field only
 * holds a written personal name (never a role), attendees only from the document's own attendee line.
 */
export function mapMinutesJson(json: unknown, input: SummarizeInput): { summary: MeetingSummary; warnings: string[] } {
  const mapped = mapSummaryJson(json, { ...input, transcript: { ...input.transcript, durationSec: 0 } });
  const warnings = mapped.warnings.filter((w) => !w.startsWith('근거 타임스탬프 없음') && !w.startsWith('타임스탬프 무효'));
  const s = mapped.summary;
  const text = minutesText(input.transcript);
  const hay = normalizeForCompare(text);

  const roleMap = input.meta.roleMap ?? {};
  // names the user gave for this import (role map, entered attendees) are people even when the text only says the role
  const given = new Set([...Object.values(roleMap), ...input.meta.attendees].map((n) => normalizeForCompare(n)).filter((k) => k !== ''));
  const person = (v: string | null): string | null => {
    if (v === null) return null;
    const t = v.trim();
    if (t === '' || isRoleOnly(t)) return null;
    const key = normalizeForCompare(t);
    if (key !== '' && (hay.includes(key) || given.has(key))) return t;
    warnings.push(`이름으로 확인되지 않아 비움: ${t}`);
    return null;
  };

  s.clarifications = s.clarifications.map((c) => ({ ...c, speaker: person(c.speaker), timestamps: [] }));
  s.decisions = s.decisions.map((d) => ({ ...d, decidedBy: person(d.decidedBy), timestamps: [] }));
  s.actionItems = s.actionItems.map((a) => {
    const owner = person(a.owner);
    return { ...a, owner, ownerInferred: owner === null ? false : a.ownerInferred, timestamps: [] };
  });
  s.topics = s.topics.map((t) => ({
    ...t,
    timestamps: [],
    points: t.points.map((p) => ({ ...p, speaker: person(p.speaker), timestamps: [] })),
  }));
  s.corrections = [];

  // A section headed by a mapped role ("TL 주요 코멘트 · ...") is that person's: fill empty speakers.
  for (const [role, name] of Object.entries(roleMap)) {
    const esc = role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${esc}(?![\\p{L}\\p{N}])`, 'u');
    for (const t of s.topics) {
      if (!re.test(t.title.trim())) continue;
      for (const p of t.points) if (p.speaker === null) p.speaker = name;
    }
  }

  const attHay = normalizeForCompare(attendeeLines(text));
  s.attendeesDetected = s.attendeesDetected.filter((n) => {
    if (isRoleOnly(n)) return false;
    const key = normalizeForCompare(n);
    if (key !== '' && attHay !== '' && attHay.includes(key)) return true;
    warnings.push(`참석자 목록에서 확인되지 않아 뺌: ${n}`);
    return false;
  });

  const keep = new Set(
    [...s.attendeesDetected, ...s.actionItems.map((a) => a.owner ?? ''), ...input.meta.attendees]
      .filter((n) => n.trim() !== '')
      .map((n) => normalizeForCompare(n)),
  );
  s.newPeople = s.newPeople.filter((n) => !isRoleOnly(n) && !SPEAKER_LABEL_RE.test(n.trim()) && keep.has(normalizeForCompare(n)));

  return { summary: s, warnings };
}

export async function restructureMinutes(llm: LlmClient, input: SummarizeInput): Promise<SummarizeResult> {
  if (transcriptChars(input.transcript) < MIN_SUMMARIZABLE_CHARS) {
    throw new LlmCallError('minutes', '회의록 내용이 너무 짧아 정리하지 않았습니다. ‘원문 그대로 저장’을 써 주세요.');
  }
  const res = await callStructured<unknown>(llm, {
    stage: 'minutes',
    model: input.model,
    system: buildMinutesSystem(input.outputLanguage),
    messages: [{ role: 'user', content: buildMinutesUser(input) }],
    schemaName: 'meeting_minutes',
    schema: SUMMARY_SCHEMA,
    validationSchema: SUMMARY_VALIDATION_SCHEMA,
    maxTokens: 16000,
    timeoutMs: 240000,
  });
  const mapped = mapMinutesJson(res.value, input);
  const kindWarnings: string[] = [];
  const kindGuess = mapKindGuess(res.value as Parameters<typeof mapKindGuess>[0], input.kinds ?? [], kindWarnings);
  return {
    kindGuess,
    summary: mapped.summary,
    meetingTitle: cleanMeetingTitle((res.value as { meeting_title?: string }).meeting_title),
    model: input.model,
    warnings: [...mapped.warnings, ...kindWarnings],
    repaired: res.repaired,
    usage: res.usage,
  };
}
