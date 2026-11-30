import type { ActionUpdate, IsoDate, MeetingSummary, ProjectContext } from '../vault';
import type { LlmClient } from '../types';
import { isIsoDate, normalizeText } from '../vault';
import { buildContextUpdateSystem, buildContextUpdateUser, CONTEXT_UPDATE_SCHEMA } from './prompts/contextUpdate';
import { callStructured } from './structured';

export interface ContextProposalInput {
  project: ProjectContext;
  summary: MeetingSummary;
  meetingNote: string;
  meetingDate: IsoDate;
  model: string;
  outputLanguage: string;
}

export interface ContextProposal {
  newState: string | null;
  resolveActions: { id: string; evidence: string }[];
  updateActions: ActionUpdate[];
  warnings: string[];
}

interface ContextUpdateJson {
  resolved: { id: string; evidence: string }[];
  updated: { id: string; task: string | null; owner: string | null; due: string | null; evidence: string }[];
  new_state: string;
}

const nonEmpty = (s: string | null): string | null => (s !== null && s.trim() !== '' ? s.trim() : null);

/** Throws LlmCallError / LlmOutputError like summarizeMeeting. Only ids of OPEN actions survive. */
export async function proposeContextUpdate(llm: LlmClient, input: ContextProposalInput): Promise<ContextProposal> {
  const res = await callStructured<ContextUpdateJson>(llm, {
    stage: 'context-update',
    model: input.model,
    system: buildContextUpdateSystem(input.outputLanguage),
    messages: [{ role: 'user', content: buildContextUpdateUser(input) }],
    schemaName: 'context_update',
    schema: CONTEXT_UPDATE_SCHEMA,
    maxTokens: 4000,
    timeoutMs: 120000,
  });
  const j = res.value;
  const warnings: string[] = [];
  const openIds = new Set(input.project.actions.filter((a) => !a.done).map((a) => a.id));

  const seenResolve = new Set<string>();
  const resolveActions: { id: string; evidence: string }[] = [];
  for (const r of j.resolved) {
    if (!openIds.has(r.id)) {
      warnings.push(`열린 액션에 없는 id를 무시함 (완료 처리): ${r.id}`);
      continue;
    }
    if (seenResolve.has(r.id)) continue;
    seenResolve.add(r.id);
    resolveActions.push({ id: r.id, evidence: r.evidence.trim() });
  }

  const updateActions: ActionUpdate[] = [];
  for (const u of j.updated) {
    if (!openIds.has(u.id)) {
      warnings.push(`열린 액션에 없는 id를 무시함 (수정): ${u.id}`);
      continue;
    }
    if (seenResolve.has(u.id)) {
      warnings.push(`완료 처리와 수정이 겹쳐 수정을 무시함: ${u.id}`);
      continue;
    }
    const due = u.due !== null && isIsoDate(u.due.trim()) ? u.due.trim() : null;
    const task = nonEmpty(u.task);
    const owner = nonEmpty(u.owner);
    if (task === null && owner === null && due === null) {
      warnings.push(`변경 내용이 없는 수정을 무시함: ${u.id}`);
      continue;
    }
    updateActions.push({ id: u.id, task, owner, ownerInferred: null, due, evidence: u.evidence.trim() });
  }

  const proposed = normalizeText(j.new_state);
  const newState = proposed.trim() === '' || proposed === normalizeText(input.project.state) ? null : proposed;

  return { newState, resolveActions, updateActions, warnings };
}
