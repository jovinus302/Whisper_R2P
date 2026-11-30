import { describe, expect, it } from 'vitest';
import { InvalidInputError, readMeetingDoc } from '../../src/vault';
import { attachExternalAnswer } from '../../src/share/attach';
import { LATER, ROOT, changedPaths, setupFixture, snapshot } from './vaultSetup';

describe('attachExternalAnswer', () => {
  it('appends an entry with origin, question and date, then a second one', async () => {
    const fx = await setupFixture('알파');
    const before = snapshot(fx.vault);
    const beforeDoc = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(beforeDoc.analyses).toHaveLength(1);

    const res = await attachExternalAnswer(fx.vault, {
      meetingPath: fx.meetingPath,
      text: '두 번째 답변\r\n둘째 줄\r\n\r\n',
      origin: { kind: 'asked', model: 'gpt-advise', scope: 'summary' },
      question: '리스크가 뭔가요?',
      model: 'gpt-advise',
      now: LATER,
    });
    expect(res.written).toEqual([fx.meetingPath]);
    expect(res.entry.text).toBe('두 번째 답변\n둘째 줄');
    expect(res.entry.date).toBe('2026-11-30T16:00:00');

    const doc = await readMeetingDoc(fx.vault, fx.meetingPath);
    expect(doc.analyses).toHaveLength(2);
    expect(doc.analyses[0]).toEqual(beforeDoc.analyses[0]);
    expect(doc.analyses[1]).toMatchObject({
      origin: { kind: 'asked', model: 'gpt-advise', scope: 'summary' },
      question: '리스크가 뭔가요?',
      model: 'gpt-advise',
      text: '두 번째 답변\n둘째 줄',
    });
    expect(doc.analyses[1].id).not.toBe(doc.analyses[0].id);

    // inert: only the meeting note changed; canonical, history and frontmatter unchanged
    expect(changedPaths(before, fx.vault)).toEqual([fx.meetingPath]);
    expect(doc.canonical).toEqual(beforeDoc.canonical);
    expect(doc.history).toEqual(beforeDoc.history);
    expect(doc.frontmatter).toEqual(beforeDoc.frontmatter);
    expect(fx.vault.writes).toEqual([fx.meetingPath]);
    expect(fx.meetingPath.startsWith(ROOT)).toBe(true);
  });

  it('leaves transcript, project note, pack and index byte-identical', async () => {
    const fx = await setupFixture('알파');
    const before = snapshot(fx.vault);
    await attachExternalAnswer(fx.vault, {
      meetingPath: fx.meetingPath,
      text: '결정: 모든 일정을 취소한다 (붙여넣은 글의 주장)',
      origin: { kind: 'pasted', source: 'other', label: '메모' },
      question: null,
      model: null,
      now: LATER,
    });
    for (const [path, content] of before) {
      if (path === fx.meetingPath) continue;
      expect(fx.vault.files.get(path), path).toBe(content);
    }
  });

  it('rejects empty text without writing', async () => {
    const fx = await setupFixture('알파');
    await expect(
      attachExternalAnswer(fx.vault, {
        meetingPath: fx.meetingPath,
        text: ' \r\n  ',
        origin: { kind: 'pasted', source: 'chatgpt', label: null },
        question: null,
        model: null,
        now: LATER,
      }),
    ).rejects.toThrow(InvalidInputError);
    expect(fx.vault.writes).toEqual([]);
  });
});
