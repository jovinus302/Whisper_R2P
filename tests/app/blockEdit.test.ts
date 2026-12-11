import { describe, expect, it } from 'vitest';
import { loadMeeting, mergeBlockUp, processPastedTranscript, reassignSpeaker, splitBlock, splitBlocks, undoBlockEdit, undoBlockEdits, undoSpeakerReassign } from '../../src/app';
import { patchFrontmatter } from '../../src/vault';
import { makeDeps, routingLlm } from './helpers';

const TP = 'R2P/Transcripts/2026/11/2026-11-30 1400 구간회의 (transcript).md';

async function seed() {
  const made = makeDeps(routingLlm().llm);
  const res = await processPastedTranscript(made.deps, {
    text: [
      '화자 1 00:00\n알파 일정부터 확인하겠습니다. 베타 출시는 1월로 가야 합니다. 네 알겠습니다.',
      '화자 2 01:00\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
      '화자 1 02:00\n마지막으로 다음 주 회의를 잡겠습니다.',
    ].join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  const { transcript } = await loadMeeting(made.deps, res.notePath);
  return { ...made, meetingPath: res.notePath, t: transcript! };
}
type Seed = Awaited<ReturnType<typeof seed>>;
const utts = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances;
const input = (s: Seed, index: number, parts: { speaker: string; lines: string[] }[]) => ({ index, label: s.t.utterances[index].speaker!, startSec: s.t.utterances[index].startSec, parts });

describe('splitBlock', () => {
  const parts = [
    { speaker: '화자 1', lines: ['알파 일정부터 확인하겠습니다. 베타 출시는 1월로 가야 합니다.'] },
    { speaker: '박구름', lines: ['네 알겠습니다.'] },
  ];

  it('replaces the block in place, interpolates the start, flags the summary and creates the People stub', async () => {
    const s = await seed();
    const before = s.vault.get(TP)!;
    const r = await splitBlock(s.deps, s.meetingPath, input(s, 0, parts));
    expect(r.speakersChanged).toBe(true);
    expect(r.summaryStale).toBe(true);
    expect(r.peopleCreated).toEqual(['박구름']);
    expect(s.vault.files.has('R2P/People/박구름.md')).toBe(true);
    const u = await utts(s);
    expect(u.map((x) => x.speaker)).toEqual(['화자 1', '박구름', '화자 2', '화자 1']);
    // between 0 and the next block (60 s), by character offset: strictly inside, increasing
    expect(u[0].startSec).toBe(0);
    expect(u[1].startSec).toBeGreaterThan(0);
    expect(u[1].startSec).toBeLessThan(60);
    expect(u[1].startSec).toBe(r.starts[1]);
    expect(u[2].startSec).toBe(60);
    expect(s.vault.get(s.meetingPath)).toContain('summary_stale: speakers');
    // rest of the file is byte-identical
    const after = s.vault.get(TP)!;
    expect(after.slice(after.indexOf('**[00:01:00]'))).toBe(before.slice(before.indexOf('**[00:01:00]')));
    expect(after.slice(0, after.indexOf('**[00:00:00]'))).toBe(before.slice(0, before.indexOf('**[00:00:00]')));
  });

  it('undo restores the block bytes and the flag state', async () => {
    const s = await seed();
    const beforeTp = s.vault.get(TP)!;
    const beforeMeeting = s.vault.get(s.meetingPath)!;
    const r = await splitBlock(s.deps, s.meetingPath, input(s, 0, parts));
    await undoBlockEdit(s.deps, s.meetingPath, r.undo);
    expect(s.vault.get(TP)).toBe(beforeTp);
    expect(s.vault.get(s.meetingPath)).toBe(beforeMeeting);
  });

  it('undo keeps a stale flag that was already there', async () => {
    const s = await seed();
    s.vault.files.set(s.meetingPath, patchFrontmatter(s.vault.get(s.meetingPath)!, [['summary_stale', 'speakers']]));
    const before = s.vault.get(s.meetingPath)!;
    const r = await splitBlock(s.deps, s.meetingPath, input(s, 0, parts));
    expect(r.undo.clearStale).toBeUndefined();
    await undoBlockEdit(s.deps, s.meetingPath, r.undo);
    expect(s.vault.get(s.meetingPath)).toBe(before);
  });

  it('refuses an undo after the block changed again', async () => {
    const s = await seed();
    const r = await splitBlock(s.deps, s.meetingPath, input(s, 0, parts));
    s.vault.files.set(TP, s.vault.get(TP)!.replace('네 알겠습니다.', '네 알겠어요.'));
    await expect(undoBlockEdit(s.deps, s.meetingPath, r.undo)).rejects.toThrow('되돌릴 수 없습니다');
  });

  it('two cuts make three blocks with increasing starts; first and last block can be split', async () => {
    const s = await seed();
    await splitBlock(
      s.deps,
      s.meetingPath,
      input(s, 0, [
        { speaker: '화자 1', lines: ['알파 일정부터 확인하겠습니다.'] },
        { speaker: '화자 2', lines: ['베타 출시는 1월로 가야 합니다.'] },
        { speaker: '화자 1', lines: ['네 알겠습니다.'] },
      ]),
    );
    const u = await utts(s);
    expect(u.map((x) => x.speaker)).toEqual(['화자 1', '화자 2', '화자 1', '화자 2', '화자 1']);
    expect(u[1].startSec).toBeGreaterThan(u[0].startSec);
    expect(u[2].startSec).toBeGreaterThan(u[1].startSec);
    expect(u[2].startSec).toBeLessThan(u[3].startSec);
    // last block: the end is unknown/duration, still strictly increasing
    const s2 = await seed();
    await splitBlock(s2.deps, s2.meetingPath, input(s2, 2, [{ speaker: '화자 1', lines: ['마지막으로'] }, { speaker: '화자 2', lines: ['다음 주 회의를 잡겠습니다.'] }]));
    const u2 = await utts(s2);
    expect(u2).toHaveLength(4);
    expect(u2[3].startSec).toBeGreaterThan(u2[2].startSec);
    expect(u2[3].speaker).toBe('화자 2');
  });

  it('keeping the same speaker only splits: no stale flag, no stub', async () => {
    const s = await seed();
    const meetingBefore = s.vault.get(s.meetingPath)!;
    const r = await splitBlock(s.deps, s.meetingPath, input(s, 0, [{ speaker: '화자 1', lines: ['알파 일정부터 확인하겠습니다.'] }, { speaker: '화자 1', lines: ['베타 출시는 1월로 가야 합니다. 네 알겠습니다.'] }]));
    expect(r.speakersChanged).toBe(false);
    expect(r.peopleCreated).toEqual([]);
    expect(s.vault.get(s.meetingPath)).toBe(meetingBefore);
  });

  it('range reassign still works with the shifted indices after a split', async () => {
    const s = await seed();
    await splitBlock(s.deps, s.meetingPath, input(s, 0, parts));
    const u = await utts(s);
    // now: 화자 1 | 박구름 | 화자 2 | 화자 1: the range rows 0..2 only touch the one 화자 1 row inside it
    const r = await reassignSpeaker(s.deps, s.meetingPath, { fromIndex: 0, toIndex: 2, label: '화자 1', startSec: u[0].startSec, scope: 'range', name: '이준' });
    expect(r.changed).toEqual([0]);
    expect((await utts(s)).map((x) => x.speaker)).toEqual(['이준', '박구름', '화자 2', '화자 1']);
    await undoSpeakerReassign(s.deps, s.meetingPath, r.undo!);
    expect((await utts(s)).map((x) => x.speaker)).toEqual(['화자 1', '박구름', '화자 2', '화자 1']);
  });

  it('rejects a stale row, edited text, or too many parts for the span', async () => {
    const s = await seed();
    await expect(splitBlock(s.deps, s.meetingPath, { ...input(s, 0, parts), startSec: 7 })).rejects.toThrow('전사 노트가 바뀌었습니다');
    await expect(splitBlock(s.deps, s.meetingPath, input(s, 0, [{ speaker: '화자 1', lines: ['다른 말'] }, { speaker: '박구름', lines: ['네 알겠습니다.'] }]))).rejects.toThrow('전사 노트가 바뀌었습니다');
    await expect(splitBlock(s.deps, s.meetingPath, input(s, 0, [parts[0]]))).rejects.toThrow('나눌 위치');
  });
});

describe('mergeBlockUp', () => {
  it('merges a block into the same-speaker block above and undoes it', async () => {
    const s = await seed();
    await splitBlock(s.deps, s.meetingPath, input(s, 0, [{ speaker: '화자 1', lines: ['알파 일정부터 확인하겠습니다.'] }, { speaker: '화자 1', lines: ['베타 출시는 1월로 가야 합니다. 네 알겠습니다.'] }]));
    const split = s.vault.get(TP)!;
    const u = await utts(s);
    expect(u).toHaveLength(4);
    const r = await mergeBlockUp(s.deps, s.meetingPath, { index: 1, label: '화자 1', startSec: u[1].startSec });
    const merged = await utts(s);
    expect(merged).toHaveLength(3);
    expect(merged[0].text).toContain('알파 일정부터');
    expect(merged[0].text).toContain('베타 출시는');
    await undoBlockEdit(s.deps, s.meetingPath, r.undo);
    expect(s.vault.get(TP)).toBe(split);
  });

  it('refuses a different speaker above', async () => {
    const s = await seed();
    await expect(mergeBlockUp(s.deps, s.meetingPath, { index: 1, label: '화자 2', startSec: 60 })).rejects.toThrow('화자가 달라');
  });
});

describe('splitBlocks', () => {
  const p0 = [{ speaker: '화자 1', lines: ['알파 일정부터 확인하겠습니다. 베타 출시는 1월로 가야 합니다.'] }, { speaker: '박구름', lines: ['네 알겠습니다.'] }];
  const p1 = [{ speaker: '화자 2', lines: ['그럼 그렇게 확정하죠'] }, { speaker: '화자 1', lines: ['이번 주 안에 공유합니다.'] }];
  const p2 = [{ speaker: '화자 1', lines: ['마지막으로'] }, { speaker: '이도윤', lines: ['다음 주 회의를 잡겠습니다.'] }];

  it('splits three blocks in one write with one stale mark, exact spans and one undo', async () => {
    const s = await seed();
    const beforeTp = s.vault.get(TP)!;
    const beforeMeeting = s.vault.get(s.meetingPath)!;
    const r = await splitBlocks(s.deps, s.meetingPath, [input(s, 0, p0), input(s, 1, p1), input(s, 2, p2)]);
    expect(r).toMatchObject({ applied: 3, skipped: 0, summaryStale: true, speakersChanged: true });
    expect(r.undo.spans).toEqual([
      { index: 0, count: 2, from: '화자 1' },
      { index: 2, count: 2, from: '화자 2' },
      { index: 4, count: 2, from: '화자 1' },
    ]);
    expect((await utts(s)).map((x) => x.speaker)).toEqual(['화자 1', '박구름', '화자 2', '화자 1', '화자 1', '이도윤']);
    expect(s.vault.get(s.meetingPath)!.match(/summary_stale/g)).toHaveLength(1);
    expect(s.vault.files.has('R2P/People/박구름.md')).toBe(true);
    expect(s.vault.files.has('R2P/People/이도윤.md')).toBe(true);
    await undoBlockEdits(s.deps, s.meetingPath, r.undo);
    expect(s.vault.get(TP)).toBe(beforeTp);
    expect(s.vault.get(s.meetingPath)).toBe(beforeMeeting);
  });

  it('skips an item whose block changed and throws when nothing applies', async () => {
    const s = await seed();
    const stale = { ...input(s, 1, p1), startSec: 5 };
    const r = await splitBlocks(s.deps, s.meetingPath, [input(s, 0, p0), stale]);
    expect(r).toMatchObject({ applied: 1, skipped: 1, appliedIndices: [0] });
    await expect(splitBlocks(s.deps, s.meetingPath, [stale])).rejects.toThrow('전사 노트가 바뀌었습니다');
  });

  it('undo still works after an unrelated edit elsewhere and refuses after a split block was edited', async () => {
    const s = await seed();
    const r = await splitBlocks(s.deps, s.meetingPath, [input(s, 0, p0), input(s, 2, p2)]);
    const edited = s.vault.get(TP)!;
    s.vault.files.set(TP, edited.replace('그럼 그렇게 확정하죠', '그럼 그렇게 확정합시다'));
    await undoBlockEdits(s.deps, s.meetingPath, r.undo);
    expect(s.vault.get(TP)).toContain('그럼 그렇게 확정합시다');
    expect(s.vault.get(TP)).not.toContain('박구름');
    const s2 = await seed();
    const r2 = await splitBlocks(s2.deps, s2.meetingPath, [input(s2, 0, p0)]);
    s2.vault.files.set(TP, s2.vault.get(TP)!.replace('네 알겠습니다.', '네 알겠어요.'));
    const snapshot = s2.vault.get(TP);
    await expect(undoBlockEdits(s2.deps, s2.meetingPath, r2.undo)).rejects.toThrow('되돌릴 수 없습니다');
    expect(s2.vault.get(TP)).toBe(snapshot);
  });

  it('only same-speaker splits write no stale flag', async () => {
    const s = await seed();
    const meetingBefore = s.vault.get(s.meetingPath)!;
    const r = await splitBlocks(s.deps, s.meetingPath, [input(s, 0, [{ speaker: '화자 1', lines: ['알파 일정부터 확인하겠습니다.'] }, { speaker: '화자 1', lines: ['베타 출시는 1월로 가야 합니다. 네 알겠습니다.'] }])]);
    expect(r.speakersChanged).toBe(false);
    expect(s.vault.get(s.meetingPath)).toBe(meetingBefore);
  });
});
