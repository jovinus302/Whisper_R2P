import { describe, expect, it } from 'vitest';
import {
  loadMeeting,
  normalizeSpeakerName,
  processPastedTranscript,
  reassignSpeaker,
  scopeIndices,
  undoSpeakerReassign,
} from '../../src/app';
import { makeDeps, routingLlm } from './helpers';

const TP = 'R2P/Transcripts/2026/11/2026-11-30 1400 구간회의 (transcript).md';

async function seed() {
  const made = makeDeps(routingLlm().llm);
  const res = await processPastedTranscript(made.deps, {
    text: [
      '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
      '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
      '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
      '화자 2 03:10\n네 알겠습니다 그렇게 진행하겠습니다.',
      '화자 1 04:10\n마지막으로 다음 주 회의를 잡겠습니다.',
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
const speakersOf = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances.map((u) => u.speaker);
const at = (s: Seed, i: number, label: string, scope: 'one' | 'fromHere' | 'all', name: string) => ({
  fromIndex: i,
  label,
  startSec: s.t.utterances[i].startSec,
  scope,
  name,
});

describe('scopeIndices', () => {
  it('covers the three scopes and null speakers', async () => {
    const s = await seed();
    expect(scopeIndices(s.t, 2, 'one')).toEqual([2]);
    expect(scopeIndices(s.t, 2, 'fromHere')).toEqual([2, 4]);
    expect(scopeIndices(s.t, 2, 'all')).toEqual([0, 2, 4]);
    const nul = { ...s.t, utterances: [{ startSec: 0, speaker: null, text: 'x' }] };
    expect(scopeIndices(nul, 0, 'all')).toEqual([]);
  });
});

describe('normalizeSpeakerName', () => {
  it('cleans separators and structural characters', () => {
    expect(normalizeSpeakerName(' 김 — 팀장 ')).toBe('김 - 팀장');
    expect(normalizeSpeakerName('[[a]]*')).toBe('a');
  });
});

describe('reassignSpeaker', () => {
  it('changes exactly one row and leaves the other notes alone', async () => {
    const s = await seed();
    const notesBefore = [...s.vault.files.entries()].filter(([k]) => k !== TP && !k.includes('People'));
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '박구름'));
    expect(r.changed).toEqual([2]);
    expect(r.undo).not.toBeNull();
    expect(r.notesUntouched).toBe(true);
    expect(r.written).toEqual([TP]);
    expect(await speakersOf(s)).toEqual(['화자 1', '화자 2', '박구름', '화자 2', '화자 1']);
    expect(r.peopleCreated).toEqual(['박구름']);
    for (const [k, v] of notesBefore) expect(s.vault.files.get(k)).toBe(v);
  });

  it('keeps neighbouring same-name rows separate', async () => {
    const s = await seed();
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '화자 2'));
    const u = (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances;
    expect(u).toHaveLength(5);
    expect(u.map((x) => x.startSec)).toEqual(s.t.utterances.map((x) => x.startSec));
  });

  it('fromHere changes only later rows of the same speaker; merging into an existing speaker makes no stub', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'fromHere', '화자 2'));
    expect(r.changed).toEqual([2, 4]);
    expect(r.peopleCreated).toEqual([]);
    expect(await speakersOf(s)).toEqual(['화자 1', '화자 2', '화자 2', '화자 2', '화자 2']);
  });

  it('promotes a partial change that removes the old label to a full rename', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 0, '화자 1', 'fromHere', '김하늘'));
    expect(r.scope).toBe('all');
    expect(r.undo).toBeNull();
    expect(r.notesUntouched).toBe(false);
    expect(s.vault.get(TP)).not.toContain('화자 1');
  });

  it('all renames every row of the speaker', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'all', '김하늘'));
    expect(r.changed).toEqual([0, 2, 4]);
    expect(await speakersOf(s)).toEqual(['김하늘', '화자 2', '김하늘', '화자 2', '김하늘']);
  });

  it('is a no-op for the same or an empty name', async () => {
    const s = await seed();
    s.vault.writes.length = 0;
    for (const name of ['화자 1', ' ']) {
      const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 0, '화자 1', 'one', name));
      expect(r.changed).toEqual([]);
    }
    expect(s.vault.writes).toEqual([]);
  });

  it('rejects a stale row', async () => {
    const s = await seed();
    await expect(reassignSpeaker(s.deps, s.meetingPath, at(s, 0, '화자 2', 'one', '김하늘'))).rejects.toThrow('전사 노트가 바뀌었습니다');
    await expect(reassignSpeaker(s.deps, s.meetingPath, { ...at(s, 0, '화자 1', 'one', '김하늘'), startSec: 999 })).rejects.toThrow(
      '전사 노트가 바뀌었습니다',
    );
  });

  it('undo restores the transcript and refuses after another change', async () => {
    const s = await seed();
    const first = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '김하늘'));
    const afterFirst = s.vault.get(TP);
    await undoSpeakerReassign(s.deps, s.meetingPath, first.undo!);
    expect(await speakersOf(s)).toEqual(['화자 1', '화자 2', '화자 1', '화자 2', '화자 1']);
    const again = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '김하늘'));
    expect(s.vault.get(TP)).toBe(afterFirst);
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '김하늘', 'one', '박구름'));
    await expect(undoSpeakerReassign(s.deps, s.meetingPath, again.undo!)).rejects.toThrow('되돌릴 수 없습니다');
  });
});
