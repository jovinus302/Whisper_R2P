import { describe, expect, it } from 'vitest';
import {
  applyClovaSpeakers,
  assignSpeakers,
  loadMeeting,
  previewClovaSpeakers,
  processPastedTranscript,
  reassignSpeaker,
  undoSpeakerReassign,
} from '../../src/app';
import { undoRecorded } from '../../src/app/undo';
import { patchFrontmatter } from '../../src/vault';
import { clovaPreviewView } from '../../src/ui/logic/clovaSpeakers';
import { makeDeps, routingLlm } from './helpers';

const TP = 'R2P/Transcripts/2026/11/2026-11-30 1400 구간회의 (transcript).md';
const HAND = '손으로 쓴 메모 한 줄입니다.';

const TURNS = [
  '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
  '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
  '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
  '화자 2 03:10\n네 알겠습니다 그렇게 진행하겠습니다.',
  '화자 1 04:10\n마지막으로 다음 주 회의를 잡겠습니다.',
];

async function seed() {
  const made = makeDeps(routingLlm().llm);
  const res = await processPastedTranscript(made.deps, {
    text: TURNS.join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  // hand-written additions: an extra frontmatter key and a line above the first header
  let text = patchFrontmatter(made.vault.get(TP)!, [['tags', '회의']]);
  text = text.replace('\n# ', `\n${HAND}\n\n# `);
  made.vault.files.set(TP, text);
  const { transcript } = await loadMeeting(made.deps, res.notePath);
  return { ...made, meetingPath: res.notePath, t: transcript! };
}

type Seed = Awaited<ReturnType<typeof seed>>;
const isHeader = (l: string): boolean => /^\*\*\[\d{2,3}:\d{2}:\d{2}\]/.test(l);

/** Only header lines may differ between two versions of the note, and all other content is kept. */
function expectOnlyHeadersChanged(before: string, after: string): void {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b).toHaveLength(a.length);
  a.forEach((l, i) => {
    if (l !== b[i]) {
      expect(isHeader(l)).toBe(true);
      expect(isHeader(b[i])).toBe(true);
    }
  });
  expect(after).toContain('tags: 회의');
  expect(after).toContain(HAND);
}

const at = (s: Seed, i: number, label: string, scope: 'one' | 'fromHere' | 'all', name: string) => ({
  fromIndex: i,
  label,
  startSec: s.t.utterances[i].startSec,
  scope,
  name,
});

describe('speaker writes keep hand-written content', () => {
  it('seed really has the extra key and line', async () => {
    const s = await seed();
    expect(s.vault.get(TP)).toContain(HAND);
    expect(s.vault.get(TP)).toContain('tags: 회의');
  });

  it('reassignSpeaker one / all, and undo', async () => {
    const s = await seed();
    const v0 = s.vault.get(TP)!;
    const one = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '김하늘'));
    const v1 = s.vault.get(TP)!;
    expect(v1).not.toBe(v0);
    expectOnlyHeadersChanged(v0, v1);
    await undoSpeakerReassign(s.deps, s.meetingPath, one.undo!);
    expect(s.vault.get(TP)).toBe(v0);
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'all', '이준'));
    expectOnlyHeadersChanged(v0, s.vault.get(TP)!);
  });

  it('assignSpeakers', async () => {
    const s = await seed();
    const v0 = s.vault.get(TP)!;
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘', '화자 2': '이준' });
    const v1 = s.vault.get(TP)!;
    expect(v1).not.toBe(v0);
    expectOnlyHeadersChanged(v0, v1);
  });

  it('applyClovaSpeakers, and undo restores the bytes', async () => {
    const s = await seed();
    const v0 = s.vault.get(TP)!;
    const names = ['김하늘', '이준', '김하늘', '이준', '박서연'];
    const times = ['00:05', '01:10', '02:10', '03:10', '04:10'];
    const clova = TURNS.map((b, i) => `${names[i]} ${times[i]}\n${b.split('\n')[1]}`).join('\n\n');
    const p = await previewClovaSpeakers(s.deps, s.meetingPath, clova);
    const r = await applyClovaSpeakers(s.deps, p);
    expect(r.changed).toBe(5);
    expectOnlyHeadersChanged(v0, s.vault.get(TP)!);
    await undoRecorded(s.vault, r.undo);
    expect(s.vault.get(TP)).toBe(v0);
  });

  it('a second import of the same Clova note has nothing left to change', async () => {
    const s = await seed();
    const names = ['김하늘', '이준', '김하늘', '이준', '박서연'];
    const times = ['00:05', '01:10', '02:10', '03:10', '04:10'];
    const clova = TURNS.map((b, i) => `${names[i]} ${times[i]}\n${b.split('\n')[1]}`).join('\n\n');
    await applyClovaSpeakers(s.deps, await previewClovaSpeakers(s.deps, s.meetingPath, clova));
    const again = await previewClovaSpeakers(s.deps, s.meetingPath, clova);
    expect(again.plan.changed).toEqual([]);
    const v = clovaPreviewView(again);
    expect(v.headline).toBe('바꿀 것이 없습니다. 이미 클로바 노트와 같습니다.');
    expect(v.canApply).toBe(false);
  });
});
