import { describe, expect, it } from 'vitest';
import { InvalidInputError, LlmCallError } from '../../src/vault';
import { askAboutMeeting } from '../../src/share/ask';
import { FakeLlm, textResult } from '../llm/fakeLlm';
import { meetingDoc, projectCtx, transcript } from './fixtures';

const now = new Date(2026, 10, 30, 17, 0, 0);
const base = {
  question: '베타 출시 일정은 어떻게 정해졌나요?',
  meeting: meetingDoc(),
  transcript,
  projectContext: projectCtx,
  model: 'gpt-advise',
  outputLanguage: 'ko',
};

describe('askAboutMeeting', () => {
  it('summary scope omits the transcript', async () => {
    const llm = new FakeLlm([textResult('1월로 정해졌습니다.')]);
    const res = await askAboutMeeting(llm, { ...base, scope: 'summary' }, now);
    const user = llm.calls[0].messages[1].content as string;
    expect(user).not.toContain('<transcript>');
    expect(user).toContain('<canonical_summary>');
    expect(user).toContain('<question scope="summary">');
    expect(user).toContain('베타 출시 일정은 어떻게 정해졌나요?');
    expect(res).toEqual({
      question: base.question,
      scope: 'summary',
      model: 'gpt-advise',
      answer: '1월로 정해졌습니다.',
      createdAt: '2026-11-30T17:00:00',
    });
  });

  it('transcript scope includes the transcript and no temperature or schema is sent', async () => {
    const llm = new FakeLlm([textResult('  [00:01:10] 이바다가 제안했습니다.  ')]);
    const res = await askAboutMeeting(llm, { ...base, scope: 'transcript' }, now);
    const req = llm.calls[0];
    expect(req.messages[1].content as string).toContain('[00:01:10] 이바다: 베타 출시는 1월로 가야 합니다.');
    expect('temperature' in req).toBe(false);
    expect(req.jsonSchema).toBeUndefined();
    expect(res.answer).toBe('[00:01:10] 이바다가 제안했습니다.');
  });

  it('works without a project and rejects empty questions / wraps transport errors', async () => {
    const llm = new FakeLlm([textResult('답')]);
    await askAboutMeeting(llm, { ...base, scope: 'summary', projectContext: null }, now);
    expect(llm.calls[0].messages[1].content as string).not.toContain('<project');
    await expect(askAboutMeeting(new FakeLlm([]), { ...base, scope: 'summary', question: ' ' }, now)).rejects.toThrow(InvalidInputError);
    await expect(askAboutMeeting(new FakeLlm([new Error('끊김')]), { ...base, scope: 'summary' }, now)).rejects.toThrow(LlmCallError);
  });
});
