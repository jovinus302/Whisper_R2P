import { describe, expect, it } from 'vitest';
import {
  CLOVA_MOVING,
  CLOVA_STALE,
  applyClovaSpeakers,
  assignSpeakers,
  loadMeeting,
  previewClovaSpeakers,
  processPastedTranscript,
} from '../../src/app';
import { undoRecorded } from '../../src/app/undo';
import { InvalidInputError, parseFrontmatter, patchFrontmatter } from '../../src/vault';
import { rawSummaryJson } from '../llm/fixtures';
import { makeDeps, routingLlm } from './helpers';

const TP = 'R2P/Transcripts/2026/11/2026-11-30 1400 구간회의 (transcript).md';

const PLUGIN_TEXT = [
  '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
  '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
  '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
  '화자 2 03:10\n네 알겠습니다 그렇게 진행하겠습니다.',
  '화자 1 04:10\n마지막으로 다음 주 회의를 잡겠습니다.',
];

/** The same five turns with Clova's names (own wording is irrelevant: only the time and the name are used). */
function clovaOf(names: string[]): string {
  const times = ['00:05', '01:10', '02:10', '03:10', '04:10'];
  return PLUGIN_TEXT.map((b, i) => `${names[i]} ${times[i]}\n${b.split('\n')[1]}`).join('\n\n');
}

async function seed() {
  const made = makeDeps(
    routingLlm({
      summary: () =>
        rawSummaryJson({
          action_items: [{ task: '초안 정리', owner: '화자 1', owner_inferred: true, due: '2026-12-04', timestamps: ['00:02:10'] }],
        }),
    }).llm,
  );
  const res = await processPastedTranscript(made.deps, {
    text: PLUGIN_TEXT.join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  return { ...made, meetingPath: res.notePath };
}

type Seed = Awaited<ReturnType<typeof seed>>;
const snapshot = (s: Seed): Map<string, string> => new Map(s.vault.files);
const speakersOf = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances.map((u) => u.speaker);
const textsOf = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances.map((u) => u.text);
const sorted = (m: Map<string, string>) => [...m.entries()].sort(([a], [b]) => a.localeCompare(b));

describe('clova speaker import', () => {
  it('previews, applies whole renames across the notes, and one undo restores every touched file', async () => {
    const s = await seed();
    const textsBefore = await textsOf(s);
    const notesBefore = s.vault.get(s.meetingPath);
    expect(notesBefore).toContain('화자 1');

    const p = await previewClovaSpeakers(s.deps, s.meetingPath, clovaOf(['김하늘', '이준', '김하늘', '이준', '김하늘']));
    expect(p.plan.rename).toEqual({ '화자 1': '김하늘', '화자 2': '이준' });
    expect(p.attendeesAfter).toEqual(['김하늘', '이준']);
    expect(p.attendeesChange).toBe(true);

    const before = snapshot(s);
    const r = await applyClovaSpeakers(s.deps, p);
    expect(r.changed).toBe(5);
    expect(r.renamed).toEqual({ '화자 1': '김하늘', '화자 2': '이준' });
    expect(r.warnings).toEqual([]);
    expect(await speakersOf(s)).toEqual(['김하늘', '이준', '김하늘', '이준', '김하늘']);
    expect(await textsOf(s)).toEqual(textsBefore);

    const doc = (await loadMeeting(s.deps, s.meetingPath)).doc;
    expect(doc.frontmatter.attendees).toEqual(['김하늘', '이준']);
    expect(doc.frontmatter.attendeesInferred).toBe(false);
    const meetingText = s.vault.get(s.meetingPath)!;
    expect(meetingText).not.toContain('화자 1');
    expect(meetingText).toContain('[[김하늘]]');
    expect(r.peopleCreated).toEqual(['김하늘', '이준']); // the summary's guessed attendees created no People notes
    expect(s.vault.files.has('R2P/People/이준.md')).toBe(true);
    expect(r.written).toContain(TP);
    expect(r.written).toContain(s.meetingPath);

    const u = await undoRecorded(s.vault, r.undo);
    expect(u.skipped).toEqual([]);
    expect(sorted(s.vault.files)).toEqual(sorted(before));
  });

  it('keeps the summary notes when a label is split between people', async () => {
    const s = await seed();
    const body = (t: string) => parseFrontmatter(t).body;
    const bodyBefore = body(s.vault.get(s.meetingPath)!);
    const p = await previewClovaSpeakers(s.deps, s.meetingPath, clovaOf(['김하늘', '김하늘', '이준', '이준', '박서준']));
    expect(p.plan.rename).toEqual({});
    const r = await applyClovaSpeakers(s.deps, p);
    expect(r.renamed).toEqual({});
    expect(await speakersOf(s)).toEqual(['김하늘', '김하늘', '이준', '이준', '박서준']);
    expect(body(s.vault.get(s.meetingPath)!)).toBe(bodyBefore);
  });

  it('refuses to apply when the transcript changed after the preview, and writes nothing', async () => {
    const s = await seed();
    const p = await previewClovaSpeakers(s.deps, s.meetingPath, clovaOf(['김하늘', '이준', '김하늘', '이준', '김하늘']));
    s.vault.files.set(TP, s.vault.get(TP)!.replace('알파 일정부터', '알파 일정을'));
    const before = snapshot(s);
    s.vault.writes.length = 0;
    await expect(applyClovaSpeakers(s.deps, p)).rejects.toThrow(CLOVA_STALE);
    await expect(applyClovaSpeakers(s.deps, p)).rejects.toBeInstanceOf(InvalidInputError);
    expect(s.vault.writes).toEqual([]);
    expect(sorted(s.vault.files)).toEqual(sorted(before));
  });

  it('refuses a meeting whose project move is unfinished', async () => {
    const s = await seed();
    s.vault.files.set(s.meetingPath, patchFrontmatter(s.vault.get(s.meetingPath)!, [['moving_from', '[[베타]]']]));
    await expect(
      previewClovaSpeakers(s.deps, s.meetingPath, clovaOf(['김하늘', '이준', '김하늘', '이준', '김하늘'])),
    ).rejects.toThrow(CLOVA_MOVING);
  });

  it('refuses with the planner message and an empty paste, writing nothing', async () => {
    const s = await seed();
    s.vault.writes.length = 0;
    await expect(
      previewClovaSpeakers(s.deps, s.meetingPath, clovaOf(['참석자 1', '참석자 2', '참석자 1', '참석자 2', '참석자 1'])),
    ).rejects.toThrow('이름이 지정된 화자가 없습니다');
    await expect(previewClovaSpeakers(s.deps, s.meetingPath, '그냥 일반 텍스트입니다.')).rejects.toBeInstanceOf(InvalidInputError);
    await expect(previewClovaSpeakers(s.deps, s.meetingPath, '  ')).rejects.toThrow('붙여넣거나');
    expect(s.vault.writes).toEqual([]);
  });

  it('trashes the unused stub of a name that the Clova speakers replaced', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '이바다' });
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(true);
    const p = await previewClovaSpeakers(s.deps, s.meetingPath, clovaOf(['김하늘', '이준', '김하늘', '이준', '김하늘']));
    const r = await applyClovaSpeakers(s.deps, p);
    expect(r.peopleTrashed).toEqual(['이바다']);
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(false);
  });
});
