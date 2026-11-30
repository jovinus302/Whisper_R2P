import { describe, expect, it } from 'vitest';
import { continuityFrom, transcribeSegment } from '../../src/transcript';
import type { AudioSegment, ChatRequest, LlmClient } from '../../src/types';

const segment = (index: number, lead: number): AudioSegment => ({
  plan: { index, startSec: index * 100, endSec: index * 100 + 100, leadOverlapSec: lead, firstFrame: 0, lastFrame: 0 },
  bytes: new Uint8Array([9, 8, 7]),
  mime: 'audio/aac',
  fileName: `s${index}.aac`,
});

function fakeLlm(reply: string) {
  const reqs: ChatRequest[] = [];
  const llm: LlmClient = {
    async chat(req) {
      reqs.push(req);
      return { text: reply, usage: { promptTokens: 100, completionTokens: 20 } };
    },
  };
  return { llm, reqs };
}
const promptOf = (r: ChatRequest) => {
  const c = r.messages[0].content;
  if (typeof c === 'string') return c;
  const t = c.find((p) => p.type === 'text');
  return t && t.type === 'text' ? t.text : '';
};

describe('transcribeSegment', () => {
  const reply = '[00:00] 화자1: 안녕하세요\n[00:05] 화자2: 네\n===ROSTER===\n화자1 — 진행자\n화자2 — 참석자';

  it('sends the audio as mp3 input and parses the reply, roster and usage', async () => {
    const { llm, reqs } = fakeLlm(reply);
    const r = await transcribeSegment(llm, segment(0, 0), { model: 'm-x', language: 'ko' });
    const parts = reqs[0].messages[0].content as { type: string }[];
    expect(parts.map((p) => p.type)).toEqual(['text', 'audio']);
    expect(parts[1]).toEqual({ type: 'audio', bytes: new Uint8Array([9, 8, 7]), format: 'mp3' });
    expect(reqs[0].model).toBe('m-x');
    expect(r.index).toBe(0);
    expect(r.model).toBe('m-x');
    expect(r.rawText).toBe(reply);
    expect(r.utterances).toEqual([
      { startSec: 0, speaker: '화자1', text: '안녕하세요' },
      { startSec: 5, speaker: '화자2', text: '네' },
    ]);
    expect(r.roster).toEqual(['화자1 — 진행자', '화자2 — 참석자']);
    expect(r.usage).toEqual({ promptTokens: 100, completionTokens: 20 });
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('prompt has the base instructions only when no hints are given', async () => {
    const { llm, reqs } = fakeLlm(reply);
    await transcribeSegment(llm, segment(0, 0), { model: 'm', language: 'ko' });
    const p = promptOf(reqs[0]);
    expect(p).toContain('Korean');
    expect(p).toContain('[mm:ss] 화자N: text');
    expect(p).toContain('===ROSTER===');
    expect(p).not.toContain('Glossary');
    expect(p).not.toContain('attendees');
    expect(p).not.toContain('Speakers identified so far');
    expect(p).not.toContain('continuation');
  });

  it('prompt contains glossary, attendees and previous roster/tail when given', async () => {
    const { llm, reqs } = fakeLlm(reply);
    await transcribeSegment(llm, segment(1, 3), {
      model: 'm',
      language: 'ko',
      glossary: ['오렌지서버', 'PearDB'],
      attendees: ['김가나', '이다라'],
      previous: {
        tailUtterances: [{ startSec: 90, speaker: '화자2', text: '마지막으로 한 말입니다' }],
        speakers: ['화자1 — 진행자', '화자2 — 질문자'],
      },
    });
    const p = promptOf(reqs[0]);
    expect(p).toContain('Glossary');
    expect(p).toContain('오렌지서버, PearDB');
    expect(p).toContain('김가나, 이다라');
    expect(p).toContain('- 화자1 — 진행자');
    expect(p).toContain('- 화자2 — 질문자');
    expect(p).toContain('화자2: 마지막으로 한 말입니다');
    expect(p).toContain('first 3 seconds');
    expect(p).toContain('next unused number');
  });

  it('postprocesses hallucinated lines and keeps raw text', async () => {
    const { llm } = fakeLlm('[00:00] 화자1: 본문입니다\n[00:09] 화자1: 시청해 주셔서 감사합니다.');
    const r = await transcribeSegment(llm, segment(0, 0), { model: 'm', language: 'ko' });
    expect(r.utterances).toHaveLength(1);
    expect(r.rawText).toContain('시청해');
  });
});

describe('continuityFrom', () => {
  it('builds tail and a cumulative sorted roster', () => {
    const prev = {
      index: 1,
      model: 'm',
      rawText: '',
      utterances: Array.from({ length: 8 }, (_, i) => ({ startSec: i, speaker: i % 2 ? '화자2' : '화자3', text: `t${i}` })),
      roster: ['화자2 — 둘째', '화자3 — 셋째'],
    };
    const c = continuityFrom(prev, { speakers: ['화자1 — 첫째', '화자2 — 예전 설명'] }, 3);
    expect(c.tailUtterances.map((u) => u.text)).toEqual(['t5', 't6', 't7']);
    expect(c.speakers).toEqual(['화자1 — 첫째', '화자2 — 둘째', '화자3 — 셋째']);
  });

  it('adds labels that appear in utterances but not in the roster', () => {
    const c = continuityFrom({ index: 0, model: 'm', rawText: '', utterances: [{ startSec: 0, speaker: '화자4', text: 'x' }] });
    expect(c.speakers).toEqual(['화자4']);
  });
});
