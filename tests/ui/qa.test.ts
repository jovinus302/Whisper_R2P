import { describe, expect, it } from 'vitest';
import { qaItems, savedItemTitle } from '../../src/ui/logic/qa';
import type { AnalysisEntry } from '../../src/vault';

const asked = (id: string, date: string, q: string | null): AnalysisEntry => ({
  id,
  origin: { kind: 'asked', model: 'm1', scope: 'summary' },
  question: q,
  date,
  model: 'm1',
  text: '답변',
});

describe('qa', () => {
  it('orders oldest first and fills a missing question', () => {
    const items = qaItems([asked('b', '2026-11-30T10:05:00', null), asked('a', '2026-11-30T10:00:00', '질문?')]);
    expect(items.map((i) => i.id)).toEqual(['a', 'b']);
    expect(items[1].question).toBe('(질문 없음)');
    expect(items[0].dateLabel).toBe('2026-11-30 10:00');
  });
  it('savedItemTitle uses the question or the first text line and truncates', () => {
    const pasted = (q: string | null, text: string): AnalysisEntry => ({
      id: 'x',
      origin: { kind: 'pasted', source: 'chatgpt', label: null },
      question: q,
      date: '2026-11-30T10:00:00',
      model: null,
      text,
    });
    expect(savedItemTitle(pasted('왜?', 'x'))).toBe('왜?');
    expect(savedItemTitle(pasted(null, '## 제목\n내용'))).toBe('제목');
    const long = savedItemTitle(pasted('가'.repeat(200), 'x'));
    expect(Array.from(long)).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
  });
});
