import { describe, expect, it } from 'vitest';
import {
  RESUMMARIZE_MOVING,
  FinalizeCancelledError,
  checkSummaryRedo,
  summaryHandEdited,
  undoSpeakerReassign,
  applyClovaSpeakers,
  assignSpeakers,
  changeMeetingKind,
  isWholeRename,
  loadMeeting,
  previewClovaSpeakers,
  processPastedTranscript,
  reassignSpeaker,
  resummarizeMeeting,
} from '../../src/app';
import { CanonicalLockedError, InvalidInputError, correctCanonicalSummary, patchFrontmatter } from '../../src/vault';
import { rawSummaryJson } from '../llm/fixtures';
import { makeDeps, promptText, routingLlm } from './helpers';

const TP = 'R2P/Transcripts/2026/11/2026-11-30 1400 구간회의 (transcript).md';

const PLUGIN_TEXT = [
  '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
  '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
  '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
  '화자 2 03:10\n네 알겠습니다 그렇게 진행하겠습니다.',
  '화자 1 04:10\n마지막으로 다음 주 회의를 잡겠습니다.',
];

function clovaOf(names: string[]): string {
  const times = ['00:05', '01:10', '02:10', '03:10', '04:10'];
  return PLUGIN_TEXT.map((b, i) => `${names[i]} ${times[i]}\n${b.split('\n')[1]}`).join('\n\n');
}

async function seed() {
  let n = 0;
  const r = routingLlm({
    summary: () =>
      rawSummaryJson({
        summary: [n++ === 0 ? '첫 요약입니다.' : '새 요약입니다.'],
        action_items: [{ task: '초안 정리', owner: '화자 1', owner_inferred: true, due: '2026-12-04', timestamps: ['00:02:10'] }],
      }),
  });
  const made = makeDeps(r.llm);
  const res = await processPastedTranscript(made.deps, {
    text: PLUGIN_TEXT.join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  const { transcript } = await loadMeeting(made.deps, res.notePath);
  return { ...made, ...r, meetingPath: res.notePath, t: transcript! };
}

type Seed = Awaited<ReturnType<typeof seed>>;
const fmOf = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).doc.frontmatter;
const one = (s: Seed, i: number, name: string) => ({
  fromIndex: i,
  label: s.t.utterances[i].speaker as string,
  startSec: s.t.utterances[i].startSec,
  scope: 'one' as const,
  name,
});

describe('isWholeRename', () => {
  it('is true for whole-label renames and merges, false for partial changes, splits and named unknowns', () => {
    expect(isWholeRename(['a', 'b', 'a'], ['x', 'y', 'x'])).toBe(true);
    expect(isWholeRename(['a', 'b', 'a'], ['x', 'x', 'x'])).toBe(true);
    expect(isWholeRename(['a', 'b', 'a'], ['a', 'b', 'a'])).toBe(true);
    expect(isWholeRename(['a', 'b', 'a'], ['x', 'b', 'a'])).toBe(false);
    expect(isWholeRename(['a', 'b', 'a'], ['x', 'b', 'y'])).toBe(false);
    expect(isWholeRename(['a', null], ['a', 'x'])).toBe(false);
  });
});

describe('summary_stale flag', () => {
  it('is set by a partial reassign, not by a whole rename', async () => {
    const s = await seed();
    expect((await fmOf(s)).summaryStale).toBeUndefined();
    await assignSpeakers(s.deps, s.meetingPath, { '화자 2': '이준' });
    const r0 = await reassignSpeaker(s.deps, s.meetingPath, { ...one(s, 0, '김하늘'), scope: 'all' });
    expect(r0.summaryStale).toBe(false);
    expect((await fmOf(s)).summaryStale).toBeUndefined();

    const s2 = await seed();
    const r = await reassignSpeaker(s2.deps, s2.meetingPath, one(s2, 2, '박구름'));
    expect(r.summaryStale).toBe(true);
    expect((await fmOf(s2)).summaryStale).toBe('speakers');
    expect(r.written).toContain(s2.meetingPath);
  });

  it('is set by a Clova import with per-block changes, not by a pure whole rename', async () => {
    const whole = await seed();
    const pw = await previewClovaSpeakers(whole.deps, whole.meetingPath, clovaOf(['김하늘', '이준', '김하늘', '이준', '김하늘']));
    const rw = await applyClovaSpeakers(whole.deps, pw);
    expect(rw.summaryStale).toBe(false);
    expect((await fmOf(whole)).summaryStale).toBeUndefined();

    const split = await seed();
    const ps = await previewClovaSpeakers(split.deps, split.meetingPath, clovaOf(['김하늘', '김하늘', '이준', '이준', '박서준']));
    const rs = await applyClovaSpeakers(split.deps, ps);
    expect(rs.summaryStale).toBe(true);
    expect((await fmOf(split)).summaryStale).toBe('speakers');
  });
});

describe('resummarizeMeeting', () => {
  it('re-summarizes from the current speakers, keeps the old summary in history and the manual fields, clears the flag', async () => {
    const s = await seed();
    await changeMeetingKind(s.deps, s.meetingPath, '내부회의');
    s.vault.files.set(s.meetingPath, s.vault.get(s.meetingPath)!.replace(/## 메모\n\n?$/, '## 메모\n\n내가 쓴 메모입니다.\n'));
    await reassignSpeaker(s.deps, s.meetingPath, one(s, 2, '박구름'));
    const before = await fmOf(s);
    expect(before.summaryStale).toBe('speakers');
    const transcriptBefore = s.vault.get(TP);
    const callsBefore = s.calls.length;
    const summariesBefore = s.count.summary;

    const r = await resummarizeMeeting(s.deps, s.meetingPath);
    expect(r.final.summaryError).toBeNull();
    expect(s.count.summary).toBe(summariesBefore + 1);

    const req = s.calls.slice(callsBefore).find((c) => c.jsonSchema?.name === 'meeting_summary')!;
    expect(promptText(req)).toContain('박구름');

    const { doc } = await loadMeeting(s.deps, s.meetingPath);
    const fm = doc.frontmatter;
    expect(fm.summaryStale).toBeUndefined();
    expect(fm.title).toBe(before.title);
    expect(fm.project).toBe(before.project);
    expect(fm.meetingKind).toBe('내부회의');
    expect(fm.meetingKindAuto).toBe(false);
    expect(fm.attendees).toEqual(before.attendees);
    expect(doc.canonical?.markdown).toContain('새 요약입니다.');
    expect(doc.history).toHaveLength(1);
    expect(doc.history[0].previous.markdown).toContain('첫 요약입니다.');
    expect(s.vault.get(s.meetingPath)).toContain('내가 쓴 메모입니다.');
    expect(s.vault.get(TP)).toBe(transcriptBefore);
  });

  it('keeps action ids where items match', async () => {
    const s = await seed();
    const idBefore = (await loadMeeting(s.deps, s.meetingPath)).doc.canonical!.summary!.actionItems[0].id;
    await reassignSpeaker(s.deps, s.meetingPath, one(s, 2, '박구름'));
    await resummarizeMeeting(s.deps, s.meetingPath);
    const items = (await loadMeeting(s.deps, s.meetingPath)).doc.canonical!.summary!.actionItems;
    expect(items.map((a) => a.id)).toEqual([idBefore]);
  });

  it('asks for confirmation (force) on a reviewed note and refuses an unfinished move', async () => {
    const s = await seed();
    s.vault.files.set(s.meetingPath, patchFrontmatter(s.vault.get(s.meetingPath)!, [['status', 'reviewed']]));
    await expect(resummarizeMeeting(s.deps, s.meetingPath)).rejects.toBeInstanceOf(CanonicalLockedError);
    await expect(resummarizeMeeting(s.deps, s.meetingPath, { force: true })).resolves.toBeDefined();
    expect((await fmOf(s)).status).toBe('reviewed');

    s.vault.files.set(s.meetingPath, patchFrontmatter(s.vault.get(s.meetingPath)!, [['moving_from', '[[베타]]']]));
    await expect(resummarizeMeeting(s.deps, s.meetingPath, { force: true })).rejects.toThrow(RESUMMARIZE_MOVING);
    await expect(resummarizeMeeting(s.deps, s.meetingPath, { force: true })).rejects.toBeInstanceOf(InvalidInputError);
  });
});

describe('summary_speakers: automatic re-summary after speakers are named', () => {
  const names = { '화자 1': '김하나', '화자 2': '이두리' };

  it('a pasted two-speaker transcript is flagged generic; naming everybody makes the check automatic', async () => {
    const s = await seed();
    const l0 = await loadMeeting(s.deps, s.meetingPath);
    expect(l0.doc.frontmatter.summarySpeakers).toBe('generic');
    expect(checkSummaryRedo(l0.doc, l0.transcript, true)).toMatchObject({ auto: false, block: 'names-missing', missing: ['화자 1', '화자 2'] });

    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하나' });
    const l1 = await loadMeeting(s.deps, s.meetingPath);
    expect(checkSummaryRedo(l1.doc, l1.transcript, true)).toMatchObject({ auto: false, block: 'names-missing', missing: ['화자 2'] });

    await assignSpeakers(s.deps, s.meetingPath, { '화자 2': '이두리' });
    const l2 = await loadMeeting(s.deps, s.meetingPath);
    expect(checkSummaryRedo(l2.doc, l2.transcript, true)).toEqual({ auto: true, block: null, missing: [] });
    expect(checkSummaryRedo(l2.doc, l2.transcript, false).block).toBe('setting-off');
    expect(checkSummaryRedo(l2.doc, null, true).block).toBe('no-transcript');
  });

  it('check order: moving, reviewed, hand-edited', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, names);
    const text = s.vault.get(s.meetingPath)!;
    const check = async () => {
      const l = await loadMeeting(s.deps, s.meetingPath);
      return checkSummaryRedo(l.doc, l.transcript, true).block;
    };
    s.vault.files.set(s.meetingPath, patchFrontmatter(text, [['status', 'reviewed']]));
    expect(await check()).toBe('reviewed');
    s.vault.files.set(s.meetingPath, patchFrontmatter(text, [['moving_from', '[[베타]]']]));
    expect(await check()).toBe('moving');
    s.vault.files.set(s.meetingPath, patchFrontmatter(text, [], ['summary_speakers']));
    expect(await check()).toBe('not-generic');
    s.vault.files.set(s.meetingPath, text.replace('## 요약', '## 내가 바꾼 제목'));
    expect(await check()).toBe('edited');
  });

  it('summaryHandEdited: false after the pipeline and after a whole rename, true after a direct edit or a correction', async () => {
    const s = await seed();
    const edited = async () => summaryHandEdited((await loadMeeting(s.deps, s.meetingPath)).doc);
    expect(await edited()).toBe(false);
    await assignSpeakers(s.deps, s.meetingPath, names);
    expect(await edited()).toBe(false);
    const text = s.vault.get(s.meetingPath)!;

    // an edit that breaks the structure is detected (an in-grammar text edit is not: the summary is parsed from the text)
    s.vault.files.set(s.meetingPath, text.replace('## 요약', '## 내가 바꾼 제목'));
    expect(await edited()).toBe(true);

    s.vault.files.set(s.meetingPath, text);
    await correctCanonicalSummary(s.deps.vault, s.meetingPath, [{ find: '첫 요약입니다.', replace: '교정된 요약입니다.' }], new Date(2030, 0, 1));
    expect(await edited()).toBe(true);
  });

  it('re-summarizes with the names: flags cleared, one more history entry, title/manual kind/project kept, no carry-over warning', async () => {
    const s = await seed();
    await changeMeetingKind(s.deps, s.meetingPath, '내부회의');
    await assignSpeakers(s.deps, s.meetingPath, names);
    const before = await fmOf(s);
    expect(before.summarySpeakers).toBe('generic');

    const callsBefore = s.calls.length;
    const r = await resummarizeMeeting(s.deps, s.meetingPath);
    expect(r.warnings.filter((w) => w.includes('이어받'))).toEqual([]);
    expect(r.speakersUsed).toEqual(['김하나', '이두리', '김하나', '이두리', '김하나']);
    const req = s.calls.slice(callsBefore).find((c) => c.jsonSchema?.name === 'meeting_summary')!;
    expect(promptText(req)).toContain('이두리');

    const { doc } = await loadMeeting(s.deps, s.meetingPath);
    expect(doc.frontmatter.summarySpeakers).toBeUndefined();
    expect(doc.frontmatter.summaryStale).toBeUndefined();
    expect(doc.frontmatter.title).toBe(before.title);
    expect(doc.frontmatter.project).toBe(before.project);
    expect(doc.frontmatter.meetingKind).toBe('내부회의');
    expect(doc.history).toHaveLength(1);
    expect(doc.canonical?.markdown).toContain('새 요약입니다.');
  });

  it('re-summarizing a meeting whose speakers have names gives no carry-over warning, also after a partial change', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, names);
    const t = (await loadMeeting(s.deps, s.meetingPath)).transcript!;
    await reassignSpeaker(s.deps, s.meetingPath, { fromIndex: 2, label: t.utterances[2].speaker as string, startSec: t.utterances[2].startSec, scope: 'one', name: '박구름' });
    const r = await resummarizeMeeting(s.deps, s.meetingPath);
    expect(r.warnings.filter((w) => w.includes('이어받'))).toEqual([]);
  });

  it('a cancel before the write leaves the note unchanged', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, names);
    const before = s.vault.get(s.meetingPath);
    const flag = { aborted: false };
    const p = resummarizeMeeting(s.deps, s.meetingPath, {
      signal: flag,
      onStage: (st) => {
        if (st === 'summarize') flag.aborted = true;
      },
    });
    await expect(p).rejects.toBeInstanceOf(FinalizeCancelledError);
    expect(s.vault.get(s.meetingPath)).toBe(before);
  });

  it('undoing a partial reassign that set summary_stale clears it again; a flag that was already set stays', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, one(s, 2, '박구름'));
    expect((await fmOf(s)).summaryStale).toBe('speakers');
    await undoSpeakerReassign(s.deps, s.meetingPath, r.undo!);
    expect((await fmOf(s)).summaryStale).toBeUndefined();

    const r1 = await reassignSpeaker(s.deps, s.meetingPath, one(s, 2, '박구름'));
    const r2 = await reassignSpeaker(s.deps, s.meetingPath, one(s, 3, '최바다'));
    expect(r2.summaryStale).toBe(false); // the flag was already there: nothing newly written
    await undoSpeakerReassign(s.deps, s.meetingPath, r2.undo!);
    expect((await fmOf(s)).summaryStale).toBe('speakers');
    await undoSpeakerReassign(s.deps, s.meetingPath, r1.undo!);
    expect((await fmOf(s)).summaryStale).toBeUndefined();
  });

  it('a placeholder summary is never marked stale', async () => {
    const failing = makeDeps(
      routingLlm({
        summary: () => {
          throw new Error('fail');
        },
      }).llm,
    );
    const res = await processPastedTranscript(failing.deps, {
      text: PLUGIN_TEXT.join('\n\n'),
      title: '실패회의',
      project: '알파',
      attendees: [],
      startedAt: new Date(2026, 10, 30, 15, 0, 0),
    });
    const { doc, transcript } = await loadMeeting(failing.deps, res.notePath);
    expect(doc.canonical?.origin.kind).toBe('placeholder');
    const t = transcript!;
    const r = await reassignSpeaker(failing.deps, res.notePath, {
      fromIndex: 2,
      label: t.utterances[2].speaker as string,
      startSec: t.utterances[2].startSec,
      scope: 'one',
      name: '박구름',
    });
    expect(r.summaryStale).toBe(false);
    expect((await loadMeeting(failing.deps, res.notePath)).doc.frontmatter.summaryStale).toBeUndefined();
  });
});

describe('FinalizeResult.speakersPending', () => {
  it('lists the generic labels of a summary made under unnamed speakers, and nothing for named ones', async () => {
    const mk = () => makeDeps(routingLlm({ summary: () => rawSummaryJson({ summary: ['요약입니다.'] }) }).llm);
    const a = mk();
    const unnamed = await processPastedTranscript(a.deps, { text: PLUGIN_TEXT.join('\n\n'), title: '무명회의', project: '알파', attendees: [], startedAt: new Date(2026, 10, 30, 14, 0, 0) });
    expect(unnamed.final.speakersPending).toEqual(['화자 1', '화자 2']);

    const b = mk();
    const named = await processPastedTranscript(b.deps, { text: clovaOf(['김하나', '이두리', '김하나', '이두리', '김하나']), title: '유명회의', project: '알파', attendees: [], startedAt: new Date(2026, 10, 30, 15, 0, 0) });
    expect(named.final.speakersPending).toEqual([]);
    expect((await loadMeeting(b.deps, named.notePath)).doc.frontmatter.summarySpeakers).toBeUndefined();
  });
});

describe('resummarize with guessed attendees', () => {
  it('re-derives a guessed attendee list instead of confirming it: the flag stays and no People note appears', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘' });
    s.vault.files.set(
      s.meetingPath,
      patchFrontmatter(s.vault.get(s.meetingPath), [['attendees', ['[[김하늘]]', '[[이바다]]']], ['attendees_inferred', true]]),
    );
    s.vault.files.delete('R2P/People/이바다.md');
    await resummarizeMeeting(s.deps, s.meetingPath);
    const fm = await fmOf(s);
    expect(fm.attendeesInferred).toBe(true);
    expect(fm.attendees).toEqual(['김하늘']); // only the named speaker; the guessed 이바다 is not carried over
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(false);
  });
});
