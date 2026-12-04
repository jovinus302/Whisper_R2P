import type { LlmClient } from '../types';
import { kindByModelName, type MeetingKindDef } from '../kinds/model';
import { MEETING_KIND_SCHEMA, MEETING_KIND_SYSTEM, buildMeetingKindUser } from './prompts/meetingKind';
import { callStructured } from './structured';

export interface KindClassifyInput {
  kinds: readonly MeetingKindDef[];
  title: string;
  titleAuto: boolean;
  date: string;
  attendees: string[];
  speakers: string[];
  userName: string | null;
  /** The stored canonical summary lines (at most 10 are sent). The transcript is never sent. */
  summaryLines: string[];
  model: string;
}

export interface KindClassifyResult {
  kind: string | null;
  confidence: 'high' | 'medium' | 'low' | null;
  reason: string;
}

interface Json {
  kind: string;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}

/** Never throws: any failure yields `kind: null` with the message as the reason. A name outside the list is dropped. */
export async function classifyMeetingKind(llm: LlmClient, input: KindClassifyInput): Promise<KindClassifyResult> {
  try {
    if (input.kinds.length === 0) return { kind: null, confidence: null, reason: '유형 목록이 비어 있음' };
    if (input.summaryLines.every((l) => l.trim() === '')) return { kind: null, confidence: null, reason: '저장된 요약이 없음' };
    const res = await callStructured<Json>(llm, {
      stage: 'kind',
      model: input.model,
      system: MEETING_KIND_SYSTEM,
      messages: [{ role: 'user', content: buildMeetingKindUser(input) }],
      schemaName: 'meeting_kind',
      schema: MEETING_KIND_SCHEMA,
      maxTokens: 300,
      timeoutMs: 60000,
    });
    const name = res.value.kind.trim();
    const reason = res.value.reason;
    if (name === '') return { kind: null, confidence: res.value.confidence, reason };
    const found = kindByModelName(input.kinds, name);
    if (!found) return { kind: null, confidence: res.value.confidence, reason: `목록에 없는 이름 "${name}"` };
    return { kind: found.name, confidence: res.value.confidence, reason };
  } catch (e) {
    return { kind: null, confidence: null, reason: e instanceof Error ? e.message : String(e) };
  }
}
