import type { ProjectChoice } from '../vault';
import { UNSORTED_PROJECT, normalizeForCompare, sanitizeFileName, textSimilarity } from '../vault';

/** Normalised words that never name a project (a project needs a specific name). */
export const GENERIC_PROJECT_NAMES: ReadonlySet<string> = new Set(
  ['미분류', 'unsorted', '기타', '일반', '회의', '미팅', '프로젝트', '업무', '팀', '공통', '주간회의', '정기회의', '신규프로젝트', 'new project'].map(
    normalizeForCompare,
  ),
);

export const NEAR_DUPLICATE_SIMILARITY = 0.6;

const k = normalizeForCompare;

function contains(a: string, b: string): boolean {
  const x = k(a);
  const y = k(b);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return Array.from(short).length >= 2 && long.includes(short);
}

/** An existing project that `name` probably means: equal after normalising, one contains the other, or very similar. */
export function nearDuplicateProject(name: string, projects: string[]): string | null {
  let best: { p: string; score: number } | null = null;
  for (const p of projects) {
    let score = textSimilarity(p, name);
    if (k(p) === k(name)) score = 2;
    else if (contains(p, name)) score = Math.max(score, 1.5);
    else if (score < NEAR_DUPLICATE_SIMILARITY) continue;
    if (best === null || score > best.score) best = { p, score };
  }
  return best === null ? null : best.p;
}

function agrees(a: string, b: string): boolean {
  return k(a) === k(b) || textSimilarity(a, b) >= NEAR_DUPLICATE_SIMILARITY || contains(a, b);
}

/**
 * Decides whether an Unsorted automatic choice becomes a new project. Only when auto-create is enabled, the classifier
 * proposed a new project with high confidence, the summary independently names a matching new project, the name is not
 * generic and is a usable file name. A name close to an existing project is never created: it is suggested instead.
 */
export function decideAutoCreate(a: {
  choice: ProjectChoice;
  summaryNewProject: string | null;
  projects: string[];
  enabled: boolean;
}): { choice: ProjectChoice; note: string | null } {
  const { choice } = a;
  const unchanged = { choice, note: null };
  if (!a.enabled) return unchanged;
  if (choice.project !== UNSORTED_PROJECT || choice.method !== 'llm') return unchanged;
  const name = choice.suggestedProject;
  if (!name || choice.suggestedIsNew !== true || choice.suggestedConfidence !== 'high') return unchanged;
  if (a.summaryNewProject === null || a.summaryNewProject.trim() === '' || !agrees(name, a.summaryNewProject)) return unchanged;
  const clean = sanitizeFileName(name, 60, '');
  if (clean === '' || GENERIC_PROJECT_NAMES.has(k(clean))) return unchanged;
  if ((clean.match(/\p{L}/gu) ?? []).length < 2) return unchanged;
  const dup = nearDuplicateProject(clean, a.projects);
  if (dup !== null) {
    return {
      choice: { ...choice, suggestedProject: dup },
      note: `‘${clean}’ 대신 비슷한 기존 프로젝트 ‘${dup}’를 추천합니다`,
    };
  }
  return {
    choice: { project: clean, isNew: true, method: 'llm', confidence: 'high', reason: choice.reason, autoCreated: true },
    note: `새 프로젝트 ‘${clean}’를 자동으로 만들었습니다`,
  };
}
