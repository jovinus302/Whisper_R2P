import { describe, expect, it } from 'vitest';
import { decideAutoCreate, nearDuplicateProject } from '../../src/context/autoProject';
import type { ProjectChoice } from '../../src/vault';

describe('nearDuplicateProject', () => {
  it('matches equal-after-normalising, containment and high similarity, but not a 1-character containment', () => {
    expect(nearDuplicateProject('r2p앱', ['R2P 앱', '다른'])).toBe('R2P 앱');
    expect(nearDuplicateProject('결제', ['결제 모듈'])).toBe('결제 모듈');
    expect(nearDuplicateProject('고객 포털 개편', ['고객 포털 개선'])).toBe('고객 포털 개선');
    expect(nearDuplicateProject('가', ['가나다'])).toBeNull();
    expect(nearDuplicateProject('감마', ['알파', '베타'])).toBeNull();
  });
});

const choice = (over: Partial<ProjectChoice> = {}): ProjectChoice => ({
  project: 'Unsorted',
  isNew: false,
  method: 'llm',
  confidence: 'high',
  reason: '근거',
  suggestedProject: '감마 출시',
  suggestedConfidence: 'high',
  suggestedIsNew: true,
  ...over,
});
const args = (over: Record<string, unknown> = {}) => ({
  choice: choice(),
  summaryNewProject: '감마 출시' as string | null,
  projects: ['알파', '베타'],
  enabled: true,
  ...over,
});

describe('decideAutoCreate', () => {
  it('creates a project only when enabled, high, new, and the summary agrees', () => {
    const r = decideAutoCreate(args());
    expect(r.choice).toMatchObject({ project: '감마 출시', isNew: true, method: 'llm', confidence: 'high', autoCreated: true });
    expect(r.note).toContain('새 프로젝트 ‘감마 출시’');
  });

  it('returns the choice unchanged otherwise', () => {
    const cases: Array<Record<string, unknown>> = [
      { enabled: false },
      { choice: choice({ suggestedConfidence: 'medium' }) },
      { choice: choice({ suggestedIsNew: false }) },
      { choice: choice({ method: 'meta' }) },
      { choice: choice({ suggestedProject: undefined }) },
      { summaryNewProject: null },
      { summaryNewProject: '완전히 다른 이름' },
      { choice: choice({ suggestedProject: '회의' }), summaryNewProject: '회의' },
      { choice: choice({ suggestedProject: '업무' }), summaryNewProject: '업무' },
      { choice: choice({ suggestedProject: '1' }), summaryNewProject: '1' },
    ];
    for (const c of cases) {
      const a = args(c);
      const r = decideAutoCreate(a);
      expect(r.choice).toBe(a.choice);
      expect(r.note).toBeNull();
    }
  });

  it('a near-duplicate stays Unsorted and suggests the existing project', () => {
    const r = decideAutoCreate(args({ projects: ['감마 출시 준비'] }));
    expect(r.choice.project).toBe('Unsorted');
    expect(r.choice.suggestedProject).toBe('감마 출시 준비');
    expect(r.note).toContain('비슷한 기존 프로젝트 ‘감마 출시 준비’');
  });
});
