import type { ProjectChoice } from '../vault';
import type { LlmClient, MeetingMeta, Transcript } from '../types';
import { UNSORTED_PROJECT, normalizeForCompare, sanitizeFileName } from '../vault';
import { buildClassifyUser, CLASSIFY_SCHEMA, CLASSIFY_SYSTEM } from './prompts/classify';
import { MIN_SUMMARIZABLE_CHARS, transcriptChars } from './summarize';
import { callStructured } from './structured';

export interface ClassifyInput {
  projects: { name: string; stateFirstLine: string }[];
  transcript: Transcript;
  meta: MeetingMeta;
  model: string;
  /** Call the model even when there is no project yet (a new project may be created from the answer). */
  allowNew?: boolean;
}

interface ClassifyJson {
  project: string | null;
  is_new: boolean;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}

/** Lowest confidence at which an EXISTING project is filled in automatically. */
export const AUTO_FILE_MIN_CONFIDENCE = 'medium' as const;

function unsorted(reason: string, confidence: ProjectChoice['confidence'] = null): ProjectChoice {
  return { project: UNSORTED_PROJECT, isNew: false, method: 'fallback', confidence, reason };
}

function meetsThreshold(c: ClassifyJson['confidence']): boolean {
  const rank = { low: 0, medium: 1, high: 2 } as const;
  return rank[c] >= rank[AUTO_FILE_MIN_CONFIDENCE];
}

/**
 * Never throws: any failure yields an Unsorted fallback choice. Never invents a project: a name that is not an
 * existing project only becomes `suggestedProject` of an Unsorted choice.
 */
export async function classifyProject(llm: LlmClient, input: ClassifyInput): Promise<ProjectChoice> {
  try {
    if (transcriptChars(input.transcript) < MIN_SUMMARIZABLE_CHARS) return unsorted('인식된 음성이 없어 미분류로 저장');
    if (input.projects.length === 0 && !input.allowNew) return unsorted('기존 프로젝트가 없어 미분류로 저장');
    const res = await callStructured<ClassifyJson>(llm, {
      stage: 'classify',
      model: input.model,
      system: CLASSIFY_SYSTEM,
      messages: [{ role: 'user', content: buildClassifyUser(input) }],
      schemaName: 'project_choice',
      schema: CLASSIFY_SCHEMA,
      maxTokens: 600,
      timeoutMs: 120000,
    });
    const j = res.value;
    const reason = j.reason;
    const name = j.project === null ? '' : j.project.trim();
    const base = { project: UNSORTED_PROJECT, isNew: false, method: 'llm' as const, confidence: j.confidence, reason };
    if (name === '') return base;
    const key = normalizeForCompare(name);
    const match = input.projects.find((p) => normalizeForCompare(p.name) === key);
    if (match) {
      if (!meetsThreshold(j.confidence)) return base;
      return { project: match.name, isNew: false, method: 'llm', confidence: j.confidence, reason };
    }
    const suggestion = sanitizeFileName(name, 60, '');
    return suggestion === ''
      ? base
      : { ...base, suggestedProject: suggestion, suggestedConfidence: j.confidence, suggestedIsNew: j.is_new };
  } catch (e) {
    return unsorted(e instanceof Error ? e.message : String(e));
  }
}
