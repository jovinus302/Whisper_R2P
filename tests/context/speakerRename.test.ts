import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { BLOCK, contextPackPath, findBlock, projectNotePath } from '../../src/vault';
import type { ActionItem, MeetingSummary } from '../../src/vault';
import {
  applyContextUpdate,
  countSpeakerLabels,
  buildMeetingContextUpdate,
  ensureProjectNote,
  renameSpeakersInMeetingNotes,
  replaceSpeakerLabels,
  writeContextPack,
} from '../../src/context';
import { action, CFG, NOW, ROOT, seedMeeting, summaryOf } from './helpers';

const PROJECT = '알파';
const NOTE_PATH = projectNotePath(ROOT, PROJECT);

function summaryFor(speaker: string, other: string, tag: string): MeetingSummary {
  return summaryOf({
    summary: [`${speaker}가 일정을 제안했고 ${other}는 반대했다.`],
    decisions: [{ text: `${speaker}의 안으로 진행 ${tag}`, decidedBy: speaker, timestamps: [70] }],
    actionItems: [action('tmp-1', `${speaker}가 요청한 초안 정리`, { owner: speaker, timestamps: [200] })],
  });
}

async function setup(): Promise<{ v: FakeVault; first: string; firstName: string; secondName: string }> {
  const v = new FakeVault();
  await ensureProjectNote(v, ROOT, PROJECT, NOW);
  const names: string[] = [];
  const paths: string[] = [];
  for (const [i, speaker] of ['화자1', '화자1'].entries()) {
    const r = await seedMeeting(v, {
      project: PROJECT,
      summary: summaryFor(speaker, '화자10', String(i)),
      meta: i === 0 ? {} : { title: '둘째', startTime: '16:00', fingerprint: 'fp-2' },
    });
    names.push(r.meetingNote);
    paths.push(r.meetingPath);
    const u = buildMeetingContextUpdate({
      project: PROJECT,
      meetingNote: r.meetingNote,
      meetingDate: '2026-11-30',
      summary: r.summary as MeetingSummary,
      proposal: null,
    });
    await applyContextUpdate(v, CFG, { ...u, newState: `${speaker}가 주도하는 상태 (${i})` }, NOW);
  }
  await writeContextPack(v, CFG, PROJECT, NOW);
  return { v, first: paths[0], firstName: names[0], secondName: names[1] };
}

describe('replaceSpeakerLabels', () => {
  it('replaces whole labels only', () => {
    const map = { 화자1: '김하늘', 화자2: '이바다' };
    expect(replaceSpeakerLabels('화자1: 안녕, 화자10, 화자2는 $& 화자1', map)).toBe('김하늘: 안녕, 화자10, 이바다는 $& 김하늘');
    expect(replaceSpeakerLabels('x화자1 화자12', map)).toBe('x화자1 화자12');
    expect(replaceSpeakerLabels('화자1 화자2', { 화자1: '화자2', 화자2: '화자1' })).toBe('화자2 화자1');
  });
});

describe('renameSpeakersInMeetingNotes', () => {
  it('rewrites this meeting only: canonical, its actions/decisions, project pack', async () => {
    const { v, first, firstName, secondName } = await setup();
    const before = v.get(NOTE_PATH);
    const r = await renameSpeakersInMeetingNotes(v, CFG, first, { 화자1: '김하늘' }, NOW);
    expect(r.written).toContain(first);
    expect(r.written).toContain(NOTE_PATH);

    const meeting = v.get(first);
    const canonical = findBlock(meeting, BLOCK.canonical)!.content;
    expect(canonical).toContain('김하늘');
    expect(canonical).not.toMatch(/화자1(?!\d)/);
    expect(canonical).toContain('화자10');

    const note = v.get(NOTE_PATH);
    const actions = findBlock(note, BLOCK.actions)!.content.split('\n');
    const mine = actions.filter((l) => l.includes(`[[${firstName}]]`));
    const theirs = actions.filter((l) => l.includes(`[[${secondName}]]`));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain('김하늘가 요청한 초안 정리');
    expect(mine[0]).toContain('— [[김하늘]]');
    expect(mine[0]).toContain(`(출처 [[${firstName}]]`);
    expect(theirs[0]).toContain('— 화자1');

    const decisions = findBlock(note, BLOCK.decisions)!.content.split('\n').filter((l) => l.trim() !== '');
    expect(decisions.find((l) => l.includes(`[[${firstName}]]`))).toContain('김하늘의 안으로 진행 0');
    expect(decisions.find((l) => l.includes(`[[${secondName}]]`))).toContain('화자1의 안으로 진행 1');

    // state was last produced by the second meeting: untouched; history entry of the first one is rewritten
    expect(findBlock(note, BLOCK.state)!.content).toContain('화자1가 주도하는 상태 (1)');
    expect(findBlock(note, BLOCK.stateHistory)!.content).toContain('김하늘가 주도하는 상태 (0)');
    // everything outside managed blocks is identical
    const strip = (t: string): string => t.replace(/<!-- r2p:begin ([a-z-]+) -->[\s\S]*?<!-- r2p:end \1 -->/g, '');
    expect(strip(note)).toBe(strip(before));

    const pack = v.get(contextPackPath(ROOT, PROJECT));
    expect(pack).toContain('김하늘');
    expect(pack).toContain('김하늘의 안으로 진행 0');
    expect(pack).toContain('화자1의 안으로 진행 1');
  });

  it('is idempotent', async () => {
    const { v, first } = await setup();
    await renameSpeakersInMeetingNotes(v, CFG, first, { 화자1: '김하늘' }, NOW);
    const snapshot = new Map(v.files);
    const r2 = await renameSpeakersInMeetingNotes(v, CFG, first, { 화자1: '김하늘' }, NOW);
    expect(r2.written).toEqual([]);
    expect(v.files).toEqual(snapshot);
  });

  it('updates the state when this meeting produced it', async () => {
    const { v, first, secondName } = await setup();
    const path = [...v.files.keys()].find((k) => k.endsWith(`${secondName}.md`))!;
    await renameSpeakersInMeetingNotes(v, CFG, path, { 화자1: '이바다' }, NOW);
    expect(findBlock(v.get(NOTE_PATH), BLOCK.state)!.content).toContain('이바다가 주도하는 상태 (1)');
    expect(first).not.toBe(path);
  });
});

describe('typed actions stay parseable', () => {
  it('renamed action lines still parse', async () => {
    const { v, first, firstName } = await setup();
    await renameSpeakersInMeetingNotes(v, CFG, first, { 화자1: '김하늘' }, NOW);
    const { parseProjectNote } = await import('../../src/context');
    const ctx = parseProjectNote(PROJECT, NOTE_PATH, v.get(NOTE_PATH));
    const a = ctx.actions.find((x: ActionItem) => x.sourceNote === firstName)!;
    expect(a.owner).toBe('김하늘');
  });
});

describe('countSpeakerLabels', () => {
  it('counts whole labels only', () => {
    expect(countSpeakerLabels('화자1 말, 화자10 말, 화자1', ['화자1'])).toBe(2);
    expect(countSpeakerLabels('김하늘이 말했다. 최김하늘은 아니다', ['김하늘'])).toBe(1);
    expect(countSpeakerLabels('아무것도', [])).toBe(0);
  });
});
