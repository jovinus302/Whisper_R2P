import { describe, expect, it } from 'vitest';
import { findAnchor, formatTranscript, postprocessUtterances, renameSpeakers, stitchTranscript } from '../../src/transcript';
import { anchorEnd } from '../../src/transcript/stitch';
import type { SegmentPlan, SegmentTranscript, Transcript, Utterance } from '../../src/types';

const item = (index: number, startSec: number, endSec: number, leadOverlapSec: number) => ({
  index,
  startSec,
  endSec,
  leadOverlapSec,
  firstFrame: 0,
  lastFrame: 0,
});
const plan3: SegmentPlan = {
  maxSegmentSeconds: 360,
  overlapSeconds: 3,
  items: [item(0, 0, 360, 0), item(1, 360, 720, 3), item(2, 720, 1000, 3)],
};
const U = (startSec: number, speaker: string | null, text: string): Utterance => ({ startSec, speaker, text });
const part = (index: number, utterances: Utterance[]): SegmentTranscript => ({ index, utterances, rawText: '', model: 'test-model' });

describe('stitchTranscript', () => {
  it('converts to global time over 3 segments and keeps order', () => {
    const t = stitchTranscript(
      [
        part(0, [U(0, '화자1', '사과 이야기를 시작합니다 첫번째'), U(100, '화자2', '배 이야기입니다 두번째')]),
        part(1, [U(3, '화자1', '포도 이야기를 하겠습니다 세번째'), U(200, '화자2', '딸기 이야기입니다 네번째')]),
        part(2, [U(3, '화자2', '수박 이야기를 하겠습니다 다섯번째'), U(100, '화자1', '참외 이야기입니다 여섯번째')]),
      ],
      plan3,
      1000,
    );
    expect(t.source).toBe('gateway');
    expect(t.model).toBe('test-model');
    expect(t.gaps).toEqual([]);
    expect(t.utterances.map((u) => u.startSec)).toEqual([0, 100, 360, 557, 720, 817]);
    expect(t.utterances.map((u) => u.speaker)).toEqual(['화자1', '화자2', '화자1', '화자2', '화자2', '화자1']);
  });

  it('time-based trim of the overlap lead (different wording, text guard cannot match)', () => {
    const t = stitchTranscript(
      [
        part(0, [U(300, '화자1', '프로젝트 일정은 다음 주까지 정리하겠습니다'), U(358, '화자2', '네 알겠습니다 감사합니다')]),
        // lead (local 0..3 = global 357..360) re-transcribed with completely different wording
        part(1, [U(1, '화자2', '예 알았어요 고맙습니다람쥐'), U(5, '화자1', '다음 안건으로 넘어가겠습니다 예산 관련입니다')]),
      ],
      { ...plan3, items: plan3.items.slice(0, 2) },
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual([
      '프로젝트 일정은 다음 주까지 정리하겠습니다',
      '네 알겠습니다 감사합니다',
      '다음 안건으로 넘어가겠습니다 예산 관련입니다',
    ]);
  });

  it('text guard drops a duplicate whose timestamp drifted past the cut', () => {
    const t = stitchTranscript(
      [
        part(0, [U(340, '화자1', '이번 분기 매출 목표는 백이십 퍼센트입니다')]),
        part(1, [U(5, '화자1', '이번 분기 매출 목표는 백이십 퍼센트입니다'), U(20, '화자2', '그럼 다음 질문입니다 비용은 어떻게 되나요')]),
      ],
      { ...plan3, items: plan3.items.slice(0, 2) },
      720,
    );
    // local 5 -> global 362 (after the cut) but it is the same sentence
    expect(t.utterances.map((u) => u.text)).toEqual(['이번 분기 매출 목표는 백이십 퍼센트입니다', '그럼 다음 질문입니다 비용은 어떻게 되나요']);
  });

  it('a lead utterance that completes a cut-off previous utterance replaces it', () => {
    const t = stitchTranscript(
      [
        part(0, [U(10, '화자1', '앞 내용입니다 충분히 길게 말합니다'), U(357, '화자2', '그래서 우리가 결정해야 할 것은')]),
        part(1, [U(0, '화자2', '그래서 우리가 결정해야 할 것은 출시 일정입니다'), U(10, '화자1', '동의합니다 그렇게 하죠 좋습니다')]),
      ],
      { ...plan3, items: plan3.items.slice(0, 2) },
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual(['앞 내용입니다 충분히 길게 말합니다', '그래서 우리가 결정해야 할 것은 출시 일정입니다', '동의합니다 그렇게 하죠 좋습니다']);
    expect(t.utterances[1].startSec).toBe(357);
  });

  it('a long previous utterance cut mid-turn: only the new remainder of the lead utterance is appended', () => {
    const long = '처음 부분은 충분히 길게 이어지는 설명입니다 중간에 여러 문장이 있고 마지막에는 그러니까 아마 사과를 우리가';
    const t = stitchTranscript(
      [
        part(0, [U(300, '화자1', long)]),
        // lead restates the end of that turn (with one wording difference) and continues past the cut
        part(1, [U(0, '화자1', '그니까 아마 사과를 우리가 수확해서 시장에 내놓는 것도 우리의 역할이 되겠죠'), U(30, '화자2', '다음 사람의 말입니다 이어서 하겠습니다')]),
      ],
      { ...plan3, items: plan3.items.slice(0, 2) },
      720,
    );
    expect(t.utterances).toHaveLength(2);
    expect(t.utterances[0].text.startsWith(long)).toBe(true);
    expect(t.utterances[0].text).toContain('수확해서 시장에 내놓는 것도 우리의 역할이 되겠죠');
    expect(t.utterances[0].text.match(/그러니까 아마/g)).toHaveLength(1);
    expect(t.utterances[1].startSec).toBe(387);
  });

  it('clamps to [0, durationSec] and to the segment window, and keeps monotonic order', () => {
    const t = stitchTranscript(
      [part(0, [U(10, '화자1', '가나다라마바사'), U(5, '화자1', '아자차카타파하'), U(9999, '화자2', '끝을 넘어선 시각')])],
      { ...plan3, items: [item(0, 0, 360, 0)] },
      300,
    );
    expect(t.utterances.map((u) => u.startSec)).toEqual([10, 10, 300]);
  });

  it('negative global times clamp to 0', () => {
    const t = stitchTranscript([part(0, [U(-4, null, '음수 시각')])], { ...plan3, items: [item(0, 0, 100, 0)] }, 100);
    expect(t.utterances[0].startSec).toBe(0);
  });

  it('records a gap for a missing segment and does not trim the next lead', () => {
    const t = stitchTranscript(
      [part(0, [U(10, '화자1', '첫 구간 내용입니다')]), part(2, [U(0, '화자2', '세번째 구간 리드 내용입니다'), U(50, '화자1', '세번째 구간 본문입니다')])],
      plan3,
      1000,
    );
    expect(t.gaps).toEqual([{ startSec: 360, endSec: 720, reason: expect.stringContaining('segment 1') }]);
    expect(t.utterances.map((u) => u.text)).toEqual(['첫 구간 내용입니다', '세번째 구간 리드 내용입니다', '세번째 구간 본문입니다']);
    expect(t.utterances[1].startSec).toBe(717);
  });

  it('no parts at all gives gaps for everything', () => {
    const t = stitchTranscript([], plan3, 1000);
    expect(t.utterances).toEqual([]);
    expect(t.gaps).toHaveLength(3);
    expect(t.gaps[2].endSec).toBe(1000);
  });

  it('accepts parts in any order', () => {
    const t = stitchTranscript([part(1, [U(10, '화자1', '둘째')]), part(0, [U(10, '화자1', '첫째')])], { ...plan3, items: plan3.items.slice(0, 2) }, 720);
    expect(t.utterances.map((u) => u.text)).toEqual(['첫째', '둘째']);
  });
});

describe('renameSpeakers', () => {
  const t: Transcript = {
    utterances: [U(0, '화자1', 'a'), U(1, '화자2', 'b'), U(2, null, 'c')],
    durationSec: 10,
    model: 'm',
    source: 'gateway',
    gaps: [],
  };
  it('is pure and leaves unknown/null speakers alone', () => {
    const r = renameSpeakers(t, { 화자1: '김철수', 화자9: 'x' });
    expect(r.utterances.map((u) => u.speaker)).toEqual(['김철수', '화자2', null]);
    expect(t.utterances[0].speaker).toBe('화자1');
    expect(r).not.toBe(t);
    expect(renameSpeakers(t, {}).utterances).toEqual(t.utterances);
  });
});

describe('postprocessUtterances', () => {
  it('drops hallucinations only when the whole utterance is one', () => {
    const r = postprocessUtterances([
      U(0, '화자1', '시청해 주셔서 감사합니다.'),
      U(1, '화자1', '구독과 좋아요 부탁드립니다'),
      U(2, '화자1', 'MBC 뉴스 김아무개입니다.'),
      U(3, '화자2', '회의에 참석해 주셔서 감사합니다. 시청해 주셔서 감사합니다 라고 쓰여 있었어요'),
      U(4, '화자2', '그 영상 구독과 좋아요 부탁드립니다 라는 멘트가 싫어요'),
    ]);
    expect(r.map((u) => u.startSec)).toEqual([3, 4]);
  });

  it('collapses runaway repetition within an utterance (>= 3 in a row only)', () => {
    const r = postprocessUtterances([
      U(0, '화자1', '그래서 네 네 네 네 네 다음으로 갑니다'),
      U(1, '화자1', '좋아요 좋아요 정말 좋아요'),
      U(2, '화자1', '이건 정말 이건 정말 이건 정말 중요합니다'),
    ]);
    expect(r.map((u) => u.text)).toEqual(['그래서 네 다음으로 갑니다', '좋아요 좋아요 정말 좋아요', '이건 정말 중요합니다']);
  });

  it('collapses 3+ identical consecutive utterances of one speaker', () => {
    const r = postprocessUtterances([U(0, '화자1', '아니요.'), U(1, '화자1', '아니요.'), U(2, '화자1', '아니요.'), U(3, '화자2', '아니요.'), U(4, '화자1', '아니요.')]);
    expect(r.map((u) => u.startSec)).toEqual([0, 3, 4]);
    expect(postprocessUtterances([U(0, '화자1', '네.'), U(1, '화자1', '네.')])).toHaveLength(2);
  });

  it('merges tiny same-speaker gaps only when configured', () => {
    const input = [U(0, '화자1', '가'), U(2, '화자1', '나'), U(4, '화자2', '다'), U(5, '화자2', '라'), U(30, '화자2', '마')];
    expect(postprocessUtterances(input)).toHaveLength(5);
    const r = postprocessUtterances(input, { mergeGapSec: 2 });
    expect(r.map((u) => u.text)).toEqual(['가 나', '다 라', '마']);
  });
});

describe('formatTranscript', () => {
  it('uses [hh:mm:ss] speaker: text', () => {
    const t: Transcript = {
      utterances: [U(0, '화자1', '안녕'), U(3725.9, '김철수', '반가워'), U(61, null, '화자 없음')],
      durationSec: 4000,
      model: 'm',
      source: 'gateway',
      gaps: [],
    };
    expect(formatTranscript(t)).toBe('[00:00:00] 화자1: 안녕\n[01:02:05] 김철수: 반가워\n[00:01:01] 화자 없음');
  });
});

describe('stitchTranscript: utterances straddling the cut without an anchor', () => {
  const plan2: SegmentPlan = { ...plan3, items: plan3.items.slice(0, 2) };
  const TAIL = '프로젝트 일정은 다음 주까지 정리하겠습니다';
  const LATER = '다음 안건으로 넘어가겠습니다 예산 관련입니다';
  // part 1 starts at global 357 (cut 360): local 2 = global 359, local 12 = global 369.

  it('keeps a new utterance that starts before the cut but runs well past it, starting at the cut', () => {
    const t = stitchTranscript(
      [part(0, [U(300, '화자1', TAIL)]), part(1, [U(2, '화자2', '완전히 새로운 주제인 예산 편성 이야기입니다'), U(12, '화자1', LATER)])],
      plan2,
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual([TAIL, '완전히 새로운 주제인 예산 편성 이야기입니다', LATER]);
    expect(t.utterances[1].startSec).toBe(360);
  });

  it('drops a straddling utterance that only rewords the tail', () => {
    const tail = '이번 분기 매출 목표는 백이십 퍼센트입니다 그리고 비용도 줄입니다';
    const t = stitchTranscript(
      [part(0, [U(340, '화자1', tail)]), part(1, [U(2, '화자1', '이번 분기 매출 목표가 백이십 퍼센트예요 그리고 비용도 줄여요'), U(12, '화자2', LATER)])],
      plan2,
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual([tail, LATER]);
  });

  it('keeps only the remainder when the straddling utterance starts with the end of the tail', () => {
    const tail = '프로젝트 일정은 다음 주까지 정리하겠습니다 그리고 예산도 확인합니다';
    const t = stitchTranscript(
      [part(0, [U(340, '화자1', tail)]), part(1, [U(2, '화자2', '정리하겠습니다 그리고 예산도 확인합니다 아울러 인력 계획도 공유드립니다'), U(12, '화자1', LATER)])],
      plan2,
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual([tail, '아울러 인력 계획도 공유드립니다', LATER]);
  });

  it('still drops an utterance wholly inside the repeated part', () => {
    const t = stitchTranscript(
      [part(0, [U(300, '화자1', TAIL)]), part(1, [U(1, '화자2', '전혀 다른 말투로 다시 적힌 반복 구간입니다'), U(4, '화자1', LATER)])],
      plan2,
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual([TAIL, LATER]);
  });

  it('backs the anchor off when the last words of the tail are garbled', () => {
    const base = '출시 일정은 다음 달 초로 확정하고 마케팅 준비를 시작합니다';
    const tail = `${base} 가나다라마바사아`;
    const cand = `${base} 하타카파햐탸캬퍄 그리고 새로운 내용을 추가합니다`;
    expect(anchorEnd(cand, tail)).toBe(-1);
    expect(findAnchor(cand, tail)).toBeGreaterThan(0);
    const t = stitchTranscript(
      [part(0, [U(340, '화자1', tail)]), part(1, [U(2, '화자1', cand), U(20, '화자2', LATER)])],
      plan2,
      720,
    );
    expect(t.utterances.map((u) => u.text)).toEqual([`${tail} 그리고 새로운 내용을 추가합니다`, LATER]);
  });
});
