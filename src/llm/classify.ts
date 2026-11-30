import type { ProjectChoice } from '../vault';
import type { LlmClient, MeetingMeta, Transcript } from '../types';
import { UNSORTED_PROJECT, normalizeForCompare, sanitizeFileName } from '../vault';
import { buildClassifyUser, CLASSIFY_SCHEMA, CLASSIFY_SYSTEM } from './prompts/classify';
import { renderTranscriptForPrompt } from './promptContext';
import { callStructured } from './structured';

export interface ClassifyInput {
  projects: { name: string; stateFirstLine: string }[];
  transcript: Transcript;
  meta: MeetingMeta;
  model: string;
}

interface ClassifyJson {
  project: string | null;
  is_new: boolean;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}

const SHORT_TRANSCRIPT_CHARS = 500;

function unsorted(reason: string, confidence: ProjectChoice['confidence'] = null): ProjectChoice {
  return { project: UNSORTED_PROJECT, isNew: false, method: 'fallback', confidence, reason };
}

/** Never throws: any failure yields an Unsorted fallback choice. */
export async function classifyProject(llm: LlmClient, input: ClassifyInput): Promise<ProjectChoice> {
  try {
    if (input.projects.length === 0 && renderTranscriptForPrompt(input.transcript).length < SHORT_TRANSCRIPT_CHARS) {
      return unsorted('기존 프로젝트가 없고 전사가 짧아 분류하지 않음');
    }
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
    if (name === '' || j.confidence === 'low') {
      return { project: UNSORTED_PROJECT, isNew: false, method: 'llm', confidence: j.confidence, reason };
    }
    const key = normalizeForCompare(name);
    const match = input.projects.find((p) => normalizeForCompare(p.name) === key);
    if (match) return { project: match.name, isNew: false, method: 'llm', confidence: j.confidence, reason };
    if (j.is_new && j.confidence === 'high') {
      const clean = sanitizeFileName(name, 60, UNSORTED_PROJECT);
      if (clean !== UNSORTED_PROJECT) return { project: clean, isNew: true, method: 'llm', confidence: j.confidence, reason };
    }
    return { project: UNSORTED_PROJECT, isNew: false, method: 'llm', confidence: j.confidence, reason };
  } catch (e) {
    return unsorted(e instanceof Error ? e.message : String(e));
  }
}
