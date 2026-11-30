import { describe, expect, it } from 'vitest';
import { parseSegmentReply, parseTranscriptLines } from '../../src/transcript';

const U = (startSec: number, speaker: string | null, text: string) => ({ startSec, speaker, text });

describe('parseTranscriptLines', () => {
  it('primary format', () => {
    expect(parseTranscriptLines('[00:00] 화자1: 안녕하세요 여러분.\n[00:21] 화자2: 네, 반갑습니다.')).toEqual([
      U(0, '화자1', '안녕하세요 여러분.'),
      U(21, '화자2', '네, 반갑습니다.'),
    ]);
  });

  it('hh:mm:ss, minutes above 59 and ranges', () => {
    const r = parseTranscriptLines('[01:02:03] 화자1: 가\n[75:10] 화자2: 나\n[00:05 - 00:09] 화자3: 다');
    expect(r.map((u) => u.startSec)).toEqual([3723, 4510, 5]);
  });

  it('timestamp after the speaker, speaker first, parentheses', () => {
    const r = parseTranscriptLines('화자1 [00:10]: 첫째\n화자2 (00:20) 둘째\n화자3: [00:30] 셋째\n[00:40] 화자 4: 넷째');
    expect(r).toEqual([U(10, '화자1', '첫째'), U(20, '화자2', '둘째'), U(30, '화자3', '셋째'), U(40, '화자4', '넷째')]);
  });

  it('missing speaker keeps the timestamp', () => {
    expect(parseTranscriptLines('[00:07] 화자 없는 문장입니다.')).toEqual([U(7, null, '화자 없는 문장입니다.')]);
  });

  it('markdown bold, bullets and code fences', () => {
    const raw = '```\n**[00:05] 화자1:** 굵은 글씨\n- [00:09] **화자2**: 목록 항목\n```';
    expect(parseTranscriptLines(raw)).toEqual([U(5, '화자1', '굵은 글씨'), U(9, '화자2', '목록 항목')]);
  });

  it('continuation lines are attached to the previous utterance, never dropped', () => {
    const raw = '[00:00] 화자1: 첫 줄\n이어지는 줄\n\n또 이어지는 줄\n[00:30] 화자2: 다음 사람';
    expect(parseTranscriptLines(raw)).toEqual([U(0, '화자1', '첫 줄 이어지는 줄 또 이어지는 줄'), U(30, '화자2', '다음 사람')]);
  });

  it('text before any marker becomes its own utterance at 0', () => {
    expect(parseTranscriptLines('머리말 없는 첫 줄\n[00:10] 화자1: 본문')).toEqual([U(0, null, '머리말 없는 첫 줄'), U(10, '화자1', '본문')]);
  });

  it('timestamp-after-the-turn style (trailing and standalone)', () => {
    const raw = '화자1: 첫 번째 발언입니다. [00:05]\n화자2: 두 번째 발언입니다.\n[00:15]\n화자1: 세 번째 [00:25]';
    expect(parseTranscriptLines(raw)).toEqual([U(5, '화자1', '첫 번째 발언입니다.'), U(15, '화자2', '두 번째 발언입니다.'), U(25, '화자1', '세 번째')]);
  });

  it('speaker without any timestamp inherits the previous start', () => {
    expect(parseTranscriptLines('[00:12] 화자1: 가\n화자2: 나')).toEqual([U(12, '화자1', '가'), U(12, '화자2', '나')]);
  });

  it('header style blocks (speaker / time on their own line)', () => {
    const raw = '화자1 00:00\n첫 문단\n둘째 문단\n\n화자2 00:44\n다른 사람';
    expect(parseTranscriptLines(raw)).toEqual([U(0, '화자1', '첫 문단 둘째 문단'), U(44, '화자2', '다른 사람')]);
  });

  it('several turns glued on one physical line are split', () => {
    const raw = '[00:00] 화자1: 가나다. [00:05] 화자2: 라마바. [00:09] 화자1: 사아자.';
    expect(parseTranscriptLines(raw)).toEqual([U(0, '화자1', '가나다.'), U(5, '화자2', '라마바.'), U(9, '화자1', '사아자.')]);
  });

  it('generic names after a timestamp (e.g. after renaming) and CRLF', () => {
    expect(parseTranscriptLines('[00:00:10] 김철수: 안녕\r\n[00:00:20] 이영희 팀장: 반가워요')).toEqual([U(10, '김철수', '안녕'), U(20, '이영희 팀장', '반가워요')]);
  });

  it('malformed header with a missing closing bracket, also mid-line', () => {
    expect(parseTranscriptLines('[00:10] 화자1: 앞 문장입니다 [00:41 화자2: 뒤 문장입니다')).toEqual([U(10, '화자1', '앞 문장입니다'), U(41, '화자2', '뒤 문장입니다')]);
  });

  it('empty and junk input', () => {
    expect(parseTranscriptLines('')).toEqual([]);
    expect(parseTranscriptLines('  \n\n```\n```')).toEqual([]);
    expect(parseTranscriptLines('그냥 한 줄')).toEqual([U(0, null, '그냥 한 줄')]);
  });
});

describe('parseSegmentReply', () => {
  it('splits the roster trailer', () => {
    const raw = '[00:00] 화자1: 안녕\n[00:04] 화자2: 네\n===ROSTER===\n화자1 — 진행자, 가장 많이 말함\n- 화자2: 질문하는 사람\n**화자3**';
    const r = parseSegmentReply(raw);
    expect(r.utterances).toHaveLength(2);
    expect(r.roster).toEqual(['화자1 — 진행자, 가장 많이 말함', '화자2 — 질문하는 사람', '화자3']);
  });

  it('tolerates marker variants and a missing trailer', () => {
    expect(parseSegmentReply('[00:00] 화자1: a\n\n--- ROSTER ---\n화자1 - 설명').roster).toEqual(['화자1 — 설명']);
    expect(parseSegmentReply('[00:00] 화자1: a\n**화자 목록**\n화자1 — x').roster).toEqual(['화자1 — x']);
    const none = parseSegmentReply('[00:00] 화자1: a');
    expect(none.roster).toEqual([]);
    expect(none.utterances).toHaveLength(1);
  });
});
