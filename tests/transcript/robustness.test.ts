import { describe, expect, it } from 'vitest';
import { continuityFrom, postprocessUtterances, stitchTranscript, transcribeSegment } from '../../src/transcript';
import { collapseRepeatedPhrases, isHallucination } from '../../src/transcript/postprocess';
import { parseSegmentReply, parseTranscriptLines } from '../../src/transcript/parse';
import { normalizeForEval } from '../../src/transcript/evaluate';
import { findAnchor, normalizeText } from '../../src/transcript/stitch';
import { summarizeMeeting } from '../../src/llm/summarize';
import { classifyProject } from '../../src/llm/classify';
import { LlmCallError } from '../../src/vault';
import type { AudioSegment, ChatRequest, LlmClient, SegmentPlan, SegmentTranscript, Utterance } from '../../src/types';
import { FakeLlm } from '../llm/fakeLlm';
import { makeMeta, makeSelected, makeTranscript } from '../llm/fixtures';

// All content below is synthetic.

const segment = (index: number, lead: number): AudioSegment => ({
  plan: { index, startSec: index * 100, endSec: index * 100 + 100, leadOverlapSec: lead, firstFrame: 0, lastFrame: 0 },
  bytes: new Uint8Array([1, 2, 3]),
  mime: 'audio/aac',
  fileName: `s${index}.aac`,
});
function fakeLlm(reply: string) {
  const reqs: ChatRequest[] = [];
  const llm: LlmClient = {
    async chat(req) {
      reqs.push(req);
      return { text: reply };
    },
  };
  return { llm, reqs };
}
const hints = { model: 'm', language: 'ko' };
const U = (startSec: number, speaker: string | null, text: string): Utterance => ({ startSec, speaker, text });
const item = (index: number, startSec: number, endSec: number, leadOverlapSec: number) => ({ index, startSec, endSec, leadOverlapSec, firstFrame: 0, lastFrame: 0 });
const part = (index: number, utterances: Utterance[]): SegmentTranscript => ({ index, utterances, rawText: '', model: 'm' });
const plan2: SegmentPlan = { maxSegmentSeconds: 360, overlapSeconds: 3, items: [item(0, 0, 360, 0), item(1, 360, 720, 3)] };

describe('case 1: empty / silent segments', () => {
  it('an empty reply, a bare roster marker and whitespace give no utterances and no failure', async () => {
    for (const reply of ['', '   \n', '===ROSTER===', '===ROSTER===\n화자1 — 진행자']) {
      const r = await transcribeSegment(fakeLlm(reply).llm, segment(0, 0), hints);
      expect(r.utterances).toEqual([]);
    }
  });

  it('drops caption-style hallucinations and non-speech tags, keeps short real English utterances', async () => {
    const reply = [
      '[00:00] 화자1: Thanks for watching!',
      '[00:02] 화자1: [silence]',
      '[00:03] 화자1: (음악)',
      '[00:04] 화자1: 시청해 주셔서 감사합니다.',
      '[00:05] 화자1: Subtitles by the community',
      '[00:06] 화자2: OK',
      '[00:07] 화자1: Yes.',
      '[00:08] 화자2: Thank you.',
      '[00:09] 화자1: API',
      '[00:10] 화자2: Right, so the deploy goes out Friday.',
    ].join('\n');
    const r = await transcribeSegment(fakeLlm(reply).llm, segment(0, 0), hints);
    expect(r.utterances.map((u) => u.text)).toEqual(['OK', 'Yes.', 'Thank you.', 'API', 'Right, so the deploy goes out Friday.']);
  });

  it('isHallucination matches only whole utterances', () => {
    expect(isHallucination('Thanks for watching')).toBe(true);
    expect(isHallucination('[BLANK_AUDIO]')).toBe(true);
    expect(isHallucination('Thanks for watching the demo with us today')).toBe(false);
    expect(isHallucination('music to my ears')).toBe(false);
  });

  it('continuityFrom keeps roster, notes and the last tail across a silent segment', () => {
    const first = continuityFrom({ index: 0, rawText: '', model: 'm', utterances: [U(10, '화자1', '첫 번째 안건입니다 시작합니다'), U(20, '화자2', '네 알겠습니다 진행하세요')], roster: ['화자1 — 진행자', '화자2 — 참석자'] });
    const silent = continuityFrom({ index: 1, rawText: '', model: 'm', utterances: [], roster: [] }, first, 6, 100);
    expect(silent.speakers).toEqual(first.speakers);
    expect(silent.notes).toEqual(first.notes);
    expect(silent.tailUtterances).toEqual(first.tailUtterances);
    expect(silent.tailUtterances.length).toBe(2);
  });

  it('a silent segment in the middle leaves no gap and does not disturb stitching', () => {
    const t = stitchTranscript([part(0, [U(5, '화자1', '시작하는 말입니다 안녕하세요')]), part(1, []), part(2, [U(10, '화자1', '다시 이어지는 말입니다 계속합니다')])], {
      maxSegmentSeconds: 360,
      overlapSeconds: 3,
      items: [item(0, 0, 360, 0), item(1, 360, 720, 3), item(2, 720, 1000, 3)],
    }, 1000);
    expect(t.gaps).toEqual([]);
    expect(t.utterances.map((u) => u.startSec)).toEqual([5, 727]);
  });

  it('summarizeMeeting refuses an empty or tiny transcript without calling the model', async () => {
    const llm = new FakeLlm([]);
    for (const utterances of [[], [U(1, '화자1', '네')], [U(1, '화자1', '...'), U(2, '화자2', '음')]]) {
      const transcript = { ...makeTranscript(), utterances };
      const err = await summarizeMeeting(llm, { transcript, meta: makeMeta(), context: makeSelected(), model: 'm', outputLanguage: 'ko' }).catch((e) => e);
      expect(err).toBeInstanceOf(LlmCallError);
      expect(String(err.message)).toContain('음성');
    }
    expect(llm.calls.length).toBe(0);
  });

  it('classifyProject does not ask the model about an empty transcript', async () => {
    const llm = new FakeLlm([]);
    const c = await classifyProject(llm, { projects: [{ name: '알파', stateFirstLine: '' }], transcript: { ...makeTranscript(), utterances: [] }, meta: makeMeta(), model: 'm' });
    expect(c.project).toBe('Unsorted');
    expect(llm.calls.length).toBe(0);
  });
});

describe('case 2: malformed replies', () => {
  it('prose, a refusal or a bare description fails the segment', async () => {
    for (const reply of [
      '죄송합니다. 이 오디오는 처리할 수 없습니다.',
      "I'm sorry, but I can't transcribe this audio.",
      'The audio contains a conversation about a product launch.',
      '[mm:ss] 화자N: text',
    ]) {
      await expect(transcribeSegment(fakeLlm(reply).llm, segment(3, 0), hints)).rejects.toThrow(/segment 3/);
    }
  });

  it('parseSegmentReply flags prose as unstructured and real lines as structured', () => {
    expect(parseSegmentReply('그냥 문장입니다').structured).toBe(false);
    expect(parseSegmentReply('[00:01] 화자1: 안녕').structured).toBe(true);
    expect(parseSegmentReply('화자1: 안녕').structured).toBe(true);
    expect(parseSegmentReply('===ROSTER===').structured).toBe(true);
  });

  it('accepts JSON (array, fenced, wrapped object) with numeric or mm:ss starts and numeric speakers', () => {
    const arr = '```json\n[{"speaker":"화자1","start":"00:05","text":"안녕하세요 여러분"},{"speaker":2,"start":12.5,"text":"네 반갑습니다"},{"text":"라벨 없음","start":"01:02"}]\n```';
    const p = parseSegmentReply(arr);
    expect(p.structured).toBe(true);
    expect(p.utterances).toEqual([U(5, '화자1', '안녕하세요 여러분'), U(12.5, '화자2', '네 반갑습니다'), U(62, null, '라벨 없음')]);
    const wrapped = parseSegmentReply('{"utterances":[{"speaker":"Speaker 3","start_time":"1:02:03","content":"긴 회의"}]}');
    expect(wrapped.utterances).toEqual([U(3723, '화자3', '긴 회의')]);
  });

  it('JSON that is not a list of turns is not mistaken for a transcript', () => {
    const p = parseSegmentReply('{"error":"quota exceeded"}');
    expect(p.structured).toBe(false);
    expect(parseSegmentReply('[1, 2, 3]').structured).toBe(false);
  });

  it('a reply cut off inside the last timestamp or line keeps the earlier text and drops the fragment', () => {
    expect(parseTranscriptLines('[00:01] 화자1: 첫 문장입니다\n[00:09')).toEqual([U(1, '화자1', '첫 문장입니다')]);
    expect(parseTranscriptLines('[00:01] 화자1: 첫 문장입니다\n[00:09] 화자2: 잘린 마지막 줄은 이렇게 [00:1')).toEqual([
      U(1, '화자1', '첫 문장입니다'),
      U(9, '화자2', '잘린 마지막 줄은 이렇게'),
    ]);
    expect(parseTranscriptLines('[00:01] 화자1: 첫 문장\n[')).toEqual([U(1, '화자1', '첫 문장')]);
  });

  it('fences, missing speakers and missing timestamps are tolerated', () => {
    const r = parseSegmentReply('```\n[00:01] 화자1: 하나\n[00:03] 둘 라벨 없음\n화자2: 셋 시각 없음\n```');
    expect(r.utterances).toEqual([U(1, '화자1', '하나'), U(3, null, '둘 라벨 없음'), U(3, '화자2', '셋 시각 없음')]);
  });

  it('echo of the continuity tail is dropped only when the clip has no repeated lead', async () => {
    const previous = {
      speakers: ['화자1 — 진행자', '화자2 — 참석자'],
      tailUtterances: [U(90, '화자1', '다음 안건으로 넘어가겠습니다'), U(95, '화자2', '네 일정부터 공유드리겠습니다')],
    };
    const reply = '화자1: 다음 안건으로 넘어가겠습니다.\n화자2: 네 일정부터 공유드리겠습니다.\n[00:02] 화자1: 새로운 이야기를 시작합니다 오늘은';
    const noLead = await transcribeSegment(fakeLlm(reply).llm, segment(1, 0), { ...hints, previous });
    expect(noLead.utterances.map((u) => u.text)).toEqual(['새로운 이야기를 시작합니다 오늘은']);
    const withLead = await transcribeSegment(fakeLlm(reply).llm, segment(1, 3), { ...hints, previous });
    expect(withLead.utterances.length).toBe(3); // stitcher dedupes the repeated lead
  });

  it('timestamps: a slip far beyond the clip does not drag the later utterances to the end; backwards ones stay ordered', () => {
    const t = stitchTranscript(
      [part(0, [U(10, '화자1', '가나다라마바사 하나'), U(9999, '화자2', '아자차카타파하 둘'), U(40, '화자1', '거너더러머버서 셋'), U(30, '화자2', '고노도로모보소 넷'), U(70, '화자1', '구누두루무부수 다섯')])],
      { ...plan2, items: [item(0, 0, 360, 0)] },
      360,
    );
    const starts = t.utterances.map((u) => u.startSec);
    expect(starts).toEqual([10, 10, 40, 40, 70]);
  });
});

describe('case 3: long monologues and loops', () => {
  const sentence = (i: number) => `이번에 설명드릴 ${i}번째 항목은 시스템 구성과 운영 절차에 관한 내용이며 담당자는 팀원들과 협의합니다`;

  it('a thousands-of-characters utterance is neither truncated nor altered by the post-filter', async () => {
    const long = Array.from({ length: 150 }, (_, i) => sentence(i)).join('. ');
    expect(long.length).toBeGreaterThan(8000);
    const r = await transcribeSegment(fakeLlm(`[00:00] 화자1: ${long}\n===ROSTER===\n화자1 — 발표자`).llm, segment(0, 0), hints);
    expect(r.utterances.length).toBe(1);
    expect(r.utterances[0].text).toBe(long);
    const notes = continuityFrom(r).notes?.[0];
    expect(notes?.chars).toBe(long.length);
  });

  it('collapses a loop of a long (>8 word) sentence, a short loop, and keeps one copy', () => {
    const s = sentence(1); // 14 words
    expect(collapseRepeatedPhrases(`서론입니다 ${Array(30).fill(s).join(' ')} 결론입니다`)).toBe(`서론입니다 ${s} 결론입니다`);
    expect(collapseRepeatedPhrases(`${Array(50).fill('네').join(' ')} 그렇습니다`)).toBe('네 그렇습니다');
  });

  it('two repeats are left alone (could be real emphasis)', () => {
    const s = sentence(2);
    expect(collapseRepeatedPhrases(`${s} ${s}`)).toBe(`${s} ${s}`);
  });

  it('a loop spread over many identical utterances of one speaker keeps one', () => {
    const us = Array.from({ length: 40 }, (_, i) => U(i * 2, '화자1', '그래서 이 부분은 다음에 다시 논의하겠습니다.'));
    expect(postprocessUtterances([...us, U(100, '화자2', '알겠습니다 그렇게 하죠')])).toHaveLength(2);
  });

  it('a loop with varying punctuation and case in a long utterance is collapsed', () => {
    const t = Array.from({ length: 12 }, (_, i) => (i % 2 ? 'Please check the Deploy plan, again.' : 'please check the deploy plan again')).join(' ');
    expect(postprocessUtterances([U(0, '화자1', `시작 ${t} 끝`)])[0].text).toBe('시작 please check the deploy plan again 끝');
  });

  it('a long utterance cut mid-turn: the continuation in the next clip is appended whole, nothing truncated', () => {
    const head = Array.from({ length: 40 }, (_, i) => sentence(i)).join(' ');
    const rest = Array.from({ length: 40 }, (_, i) => sentence(100 + i)).join(' ');
    const tailPart = sentence(39); // the last thing heard before the cut
    const t = stitchTranscript(
      [part(0, [U(0, '화자1', head)]), part(1, [U(0, '화자1', `${tailPart} ${rest}`)])],
      plan2,
      720,
    );
    expect(t.utterances).toHaveLength(1);
    expect(t.utterances[0].text).toBe(`${head} ${rest}`);
  });

  it('a long monologue continuing across the cut with a changed last words still anchors and does not duplicate', () => {
    const head = Array.from({ length: 30 }, (_, i) => sentence(i)).join(' ') + ' 그래서 마지막으로 정리하자면 일정은 확정입니다';
    const next = '그래서 마지막으로 정리하자면 일정은 확정이에요 ' + Array.from({ length: 5 }, (_, i) => sentence(200 + i)).join(' ');
    const t = stitchTranscript([part(0, [U(0, '화자1', head)]), part(1, [U(0, '화자1', next)])], plan2, 720);
    expect(t.utterances).toHaveLength(1);
    expect(t.utterances[0].text.split(sentence(200)).length - 1).toBe(1);
    expect(t.utterances[0].text.endsWith(sentence(204))).toBe(true);
    expect(t.utterances[0].text.split('그래서 마지막으로 정리하자면').length - 1).toBe(1);
  });
});

describe('case 4: mixed Korean / English text normalisation', () => {
  it('normalizeText ignores case, spacing, punctuation and Unicode composition', () => {
    expect(normalizeText('Open  API, v2!')).toBe(normalizeText('open api v2'));
    const nfd = '한글 테스트'.normalize('NFD');
    expect(nfd).not.toBe('한글 테스트');
    expect(normalizeText(nfd)).toBe(normalizeText('한글 테스트'));
    expect(normalizeForEval(nfd)).toEqual(normalizeForEval('한글 테스트'));
    expect(normalizeForEval('Open API')).toEqual(normalizeForEval('open  api'));
  });

  it('the anchor is found when the previous clip is NFD and the next one NFC', () => {
    const tail = '그래서 다음 주 월요일까지 배포 계획을 정리해서 공유드리겠습니다'.normalize('NFD');
    const cand = '정리해서 공유드리겠습니다 그리고 이어서 테스트 결과도 말씀드리면';
    expect(findAnchor(cand, tail)).toBeGreaterThan(0);
  });

  it('stitching an overlap that differs in case, spacing and in a Hangul/Latin spelling of a term still removes the repeat', () => {
    const prev = part(0, [U(0, '화자1', '지난주에 말씀드린 Kubernetes 클러스터 마이그레이션은 이번 주 금요일에 진행하겠습니다')]);
    // The next clip hears the same words at its start; the term is spelled in Hangul, with different case/spacing.
    const next = part(1, [U(0, '화자1', '말씀드린 쿠버네티스 클러스터 마이그레이션은 이번 주 금요일에 진행하겠습니다 그리고 롤백 계획도 있습니다')]);
    const t = stitchTranscript([prev, next], plan2, 720);
    const all = t.utterances.map((u) => u.text).join(' ');
    expect(all.split('금요일에 진행하겠습니다').length - 1).toBe(1);
    expect(all).toContain('롤백 계획도 있습니다');
  });

  it('a term spelled differently at the very end of the previous clip: the anchor backs off and the repeat is still removed', () => {
    const prev = part(0, [U(0, '화자1', '우리 팀은 이번 분기에 신규 서비스 출시 일정과 예산을 정리하고 마지막으로 OKR 점검을 합니다')]);
    const next = part(1, [U(0, '화자1', '신규 서비스 출시 일정과 예산을 정리하고 마지막으로 오케이알 점검을 합니다 다음은 채용 계획입니다')]);
    const t = stitchTranscript([prev, next], plan2, 720);
    const all = t.utterances.map((u) => u.text).join(' ');
    expect(all.split('신규 서비스 출시 일정과 예산').length - 1).toBe(1);
    expect(all).toContain('다음은 채용 계획입니다');
  });
});
