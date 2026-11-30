import { firstTextLine, originLabel, shortDateTime, type AnalysisEntry, type AskScope } from '../../vault';

export interface QaItem {
  id: string;
  question: string;
  answer: string;
  scope: AskScope;
  model: string | null;
  date: string;
  dateLabel: string;
}

/** Oldest first. */
export function qaItems(qa: AnalysisEntry[]): QaItem[] {
  return qa
    .filter((a) => a.origin.kind === 'asked')
    .map((a) => ({
      id: a.id,
      question: a.question !== null && a.question.trim() !== '' ? a.question.trim() : '(질문 없음)',
      answer: a.text,
      scope: a.origin.kind === 'asked' ? a.origin.scope : 'summary',
      model: a.model ?? (a.origin.kind === 'asked' ? a.origin.model : null),
      date: a.date,
      dateLabel: shortDateTime(a.date),
    }))
    .sort((p, q) => (p.date < q.date ? -1 : p.date > q.date ? 1 : 0));
}

export const ASK_SUGGESTIONS: readonly string[] = [
  '이 회의에서 정해진 것만 정리해줘',
  '누가 무엇을 언제까지 하기로 했어?',
  '아직 결론이 안 난 쟁점은?',
  '다음 회의 전에 확인할 것은?',
];

export function scopeLabel(scope: AskScope): string {
  return scope === 'transcript' ? '전사 기준' : '정리본 기준';
}

export function savedItemTitle(a: AnalysisEntry): string {
  const base = a.question !== null && a.question.trim() !== '' ? a.question.trim() : (firstTextLine(a.text) || '(내용 없음)');
  const one = base.replace(/\s+/g, ' ');
  const cs = Array.from(one);
  return cs.length > 80 ? `${cs.slice(0, 79).join('')}…` : one;
}

export function originText(a: AnalysisEntry): string {
  return originLabel(a.origin);
}
