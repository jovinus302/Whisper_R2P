import { describe, expect, it } from 'vitest';
import { buildTranscriptionPrompt, continuityFrom, transcribeSegment } from '../../src/transcript';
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

describe('roster notes and identity rule', () => {
  const mk = (index: number, utterances: { startSec: number; speaker: string; text: string }[], roster: string[] = []) => ({
    index,
    model: 'm',
    rawText: '',
    utterances,
    roster,
  });
  const long1 = '가'.repeat(30);
  const long2 = '나'.repeat(100);
  const long3 = '다'.repeat(20);

  it('accumulates chars and samples, keeps samples of silent speakers, converts to global time', () => {
    const a = continuityFrom(
      mk(0, [
        { startSec: 5, speaker: '화자1', text: long1 },
        { startSec: 40, speaker: '화자1', text: long2 },
        { startSec: 50, speaker: '화자1', text: long3 },
        { startSec: 60, speaker: '화자2', text: '짧음' },
      ]),
      undefined,
      6,
      0,
    );
    const n1 = a.notes!.find((n) => n.label === '화자1')!;
    expect(n1.chars).toBe(150);
    expect(n1.lastHeardSec).toBe(50);
    expect(n1.samples).toEqual(['나'.repeat(80) + '…', long1]);
    expect(a.notes!.find((n) => n.label === '화자2')!.samples).toEqual([]);

    const b = continuityFrom(mk(1, [{ startSec: 10, speaker: '화자2', text: '이것은 충분히 긴 문장입니다 정말로' }]), a, 6, 292);
    const m1 = b.notes!.find((n) => n.label === '화자1')!;
    expect(m1).toEqual(n1); // silent speaker unchanged
    const m2 = b.notes!.find((n) => n.label === '화자2')!;
    expect(m2.chars).toBe(2 + '이것은 충분히 긴 문장입니다 정말로'.length);
    expect(m2.lastHeardSec).toBe(302);
    expect(m2.samples).toEqual(['이것은 충분히 긴 문장입니다 정말로']);
  });

  it('renders one line per speaker with notes and the next unused label', async () => {
    const { llm, reqs } = fakeLlm('[00:00] 화자1: x');
    const previous = {
      tailUtterances: [],
      speakers: ['화자1 — 진행자', '화자3'],
      notes: [{ label: '화자1', chars: 120, lastHeardSec: 75, samples: ['첫 샘플', '둘째 샘플'] }],
    };
    await transcribeSegment(llm, segment(1, 3), { model: 'm', language: 'ko', previous, rosterNotes: true, identityRule: 'preferNew' });
    const p = promptOf(reqs[0]);
    expect(p).toContain('- 화자1 — 진행자 (about 120 chars so far, last heard at 01:15 of the meeting, sample lines: "첫 샘플" / "둘째 샘플")');
    expect(p.split('\n').filter((l) => l.startsWith('- 화자3'))).toEqual(['- 화자3']);
    expect(p).toContain('The next unused label is 화자4.');
    expect(p).toContain('when in doubt use a new label');
    expect(p).not.toContain('Never renumber existing speakers');
  });

  it('tells the model to output no utterances for a clip without intelligible speech', () => {
    for (const previous of [undefined, { tailUtterances: [], speakers: ['화자1'] }]) {
      const p = buildTranscriptionPrompt({ language: 'ko', previous }, 0);
      expect(p).toContain('no intelligible speech');
      expect(p).toContain('never invent speech or continue it from any notes');
    }
  });

  it('default prompt with previous is unchanged (no notes, strict rule)', async () => {
    const { llm, reqs } = fakeLlm('[00:00] 화자1: x');
    const previous = {
      tailUtterances: [{ startSec: 90, speaker: '화자2', text: '마지막' }],
      speakers: ['화자1 — 진행자', '화자2'],
      notes: [{ label: '화자1', chars: 120, lastHeardSec: 75, samples: ['샘플'] }],
    };
    await transcribeSegment(llm, segment(1, 3), { model: 'm', language: 'ko', previous });
    const expected = [
      'Transcribe this Korean meeting audio verbatim in Korean, with speaker diarization.',
      '',
      'Output format, one speaker turn per line:',
      '[mm:ss] 화자N: text',
      '- mm:ss is the time the turn starts, counted from the very beginning of THIS audio clip ([00:00] is the first second of the clip).',
      '- Start a new line whenever the speaker changes. Inside a long monologue start a new line with a fresh timestamp about every 30 seconds.',
      '- Label speakers 화자1, 화자2, ... in order of first appearance. One label per distinct voice.',
      '- Keep English words and product names as spoken. Do not translate, summarize, omit or invent anything.',
      '- Output only the transcript lines (no commentary, no markdown).',
      '- If the clip contains no intelligible speech (silence or noise only), output no transcript lines at all (at most the ===ROSTER=== line below); never invent speech or continue it from any notes.',
      '',
      'This clip is the continuation of a longer meeting. Its first 3 seconds repeat the end of the previous part: transcribe them too, they are there so you can recognise the voices that were speaking at that point.',
      'Speakers identified so far (voice/role notes in parentheses are only to help you recognise them):',
      '- 화자1 — 진행자',
      '- 화자2',
      'The last lines of the previous part (the speech at the very end of these lines is what you hear in the first seconds of this clip):',
      '화자2: 마지막',
      'Speaker rules: the same voice must keep the same label as in the list above. Never renumber existing speakers. Only when you hear a voice that matches none of the listed speakers, give it the next unused number. Never reuse a number for a different voice.',
      '',
      'For any other word or name you cannot identify with confidence, write it the way it sounds. Never swap it for a different, better-known word that you merely guess was meant, and never invent a name. Never write a person\'s name unless you clearly hear it in the audio.',
      '',
      'After the last transcript line, add a line containing only ===ROSTER=== and then one line for every speaker heard so far in the whole meeting (including the ones listed above):',
      '화자N — a short description (role, voice, what they talked about)',
    ].join('\n');
    expect(promptOf(reqs[0])).toBe(expected);
  });
});
