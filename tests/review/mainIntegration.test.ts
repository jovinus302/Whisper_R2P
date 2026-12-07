/**
 * Review Intelligence x the meeting features of 0.2.9-0.2.18: speaker changes of every kind keep the signal notes in
 * step, a re-summary does not extract again, and the meeting kind reaches the extraction prompt and the signal note.
 * Invented content only.
 */
import { describe, expect, it } from 'vitest';
import {
  applyClovaSpeakers,
  applyPersonRename,
  assignSpeakers,
  changeMeetingKind,
  loadMeeting,
  previewClovaSpeakers,
  previewPersonRename,
  processPastedTranscript,
  reassignSpeaker,
  resummarizeMeeting,
  undoSpeakerReassign,
} from '../../src/app';
import { undoRecorded } from '../../src/app/undo';
import { EMPTY_KIND_CONTEXT, buildExtractUser, readSignalNote, reviewKindContext, renderKindHints, signalSpeakerAfter } from '../../src/review';
import { parseKinds } from '../../src/kinds/model';
import { kindEvidenceFromNames } from '../../src/kinds/rules';
import { parseFrontmatter, reviewerNotePath, signalNotePath } from '../../src/vault';
import { makeDeps } from '../app/helpers';
import { rawSummaryJson } from '../llm/fixtures';
import { routeLlm, userText } from './helpers';

const ROOT = 'R2P';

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

/** 화자 2 reviews: signals at 01:10 (A) and 03:10 (B), and one without a quote or time (C). */
const EXTRACTION = {
  speakers: [
    { label: '화자 1', role: 'presenter' },
    { label: '화자 2', role: 'reviewer' },
  ],
  signals: [
    { speaker: '화자 2', kind: 'direction', statement: '베타 출시를 1월로 미뤄야 한다', criterion: '출시 일정', scope: 'general', quote: '베타 출시는 1월로 가야 합니다', timestamp: '00:01:10' },
    { speaker: '화자 2', kind: 'praise', statement: '진행 계획에 동의했다', criterion: '실행 계획', scope: 'specific', quote: '그렇게 진행하겠습니다', timestamp: '00:03:10' },
    { speaker: '화자 2', kind: 'concern', statement: '일정 위험이 남아 있다', criterion: '출시 일정', scope: 'general', quote: null, timestamp: null },
  ],
  new_criteria: [
    { name: '출시 일정', definition: '출시 일정이 현실적인가' },
    { name: '실행 계획', definition: '실행 계획이 구체적인가' },
  ],
};

async function seed(attendees: string[] = ['박리뷰 상무']) {
  const r = routeLlm({ signals: () => EXTRACTION });
  const made = makeDeps(r.llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: [] } });
  const res = await processPastedTranscript(made.deps, {
    text: PLUGIN_TEXT.join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees,
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  const { doc, transcript } = await loadMeeting(made.deps, res.notePath);
  return { ...made, ...r, meetingPath: res.notePath, name: doc.name, t: transcript! };
}

type Seed = Awaited<ReturnType<typeof seed>>;
const speakersOf = async (s: Seed) => (await readSignalNote(s.vault, ROOT, s.name))!.signals.map((x) => x.speaker);
const kindOnNote = (s: Seed) => parseFrontmatter(s.vault.get(signalNotePath(ROOT, s.name))!).data['meeting_kind'];
const signalCalls = (s: Seed) => s.names().filter((n) => n === 'review_signals').length;

describe('signalSpeakerAfter', () => {
  const rows = [
    { startSec: 5, before: 'a', after: 'a' },
    { startSec: 70, before: 'b', after: 'x' },
    { startSec: 130, before: 'a', after: 'a' },
    { startSec: 190, before: 'b', after: 'b' },
  ];
  it('follows the utterance of its speaker running at its second; without a time only a uniform change', () => {
    expect(signalSpeakerAfter({ speaker: 'b', timestamp: 70 }, rows)).toBe('x');
    expect(signalSpeakerAfter({ speaker: 'b', timestamp: 100 }, rows)).toBe('x'); // still b's 01:10 utterance
    expect(signalSpeakerAfter({ speaker: 'b', timestamp: 190 }, rows)).toBeUndefined();
    expect(signalSpeakerAfter({ speaker: 'b', timestamp: null }, rows)).toBeUndefined(); // b split: ambiguous
    expect(signalSpeakerAfter({ speaker: 'a', timestamp: 5 }, rows)).toBeUndefined();
    expect(signalSpeakerAfter({ speaker: null, timestamp: 70 }, rows)).toBeUndefined();
    expect(signalSpeakerAfter({ speaker: 'zz', timestamp: 70 }, rows)).toBeUndefined();
    const whole = rows.map((r) => (r.before === 'b' ? { ...r, after: 'y' } : r));
    expect(signalSpeakerAfter({ speaker: 'b', timestamp: null }, whole)).toBe('y');
    expect(signalSpeakerAfter({ speaker: 'b', timestamp: 2 }, whole)).toBe('y'); // before any b utterance: label rule
  });
});

describe('speaker changes keep the review signal notes in step', () => {
  it('a partial reassign moves only the signal said in the changed row; its undo moves it back', async () => {
    const s = await seed();
    expect(await speakersOf(s)).toEqual(['화자 2', '화자 2', '화자 2']);
    const r = await reassignSpeaker(s.deps, s.meetingPath, {
      fromIndex: 1,
      label: '화자 2',
      startSec: s.t.utterances[1].startSec,
      scope: 'one',
      name: '박리뷰',
    });
    expect(r.notesUntouched).toBe(true);
    expect(await speakersOf(s)).toEqual(['박리뷰', '화자 2', '화자 2']);
    expect(r.written).toEqual(expect.arrayContaining([signalNotePath(ROOT, s.name), reviewerNotePath(ROOT, '박리뷰')]));
    await undoSpeakerReassign(s.deps, s.meetingPath, r.undo!);
    expect(await speakersOf(s)).toEqual(['화자 2', '화자 2', '화자 2']);
    expect(s.vault.get(reviewerNotePath(ROOT, '박리뷰'))).toContain('지금은 이 리뷰어의 리뷰 신호가 없습니다');
  });

  it('a range reassign moves the signals inside the range', async () => {
    const s = await seed();
    await reassignSpeaker(s.deps, s.meetingPath, {
      fromIndex: 3,
      toIndex: 1,
      label: '화자 2',
      startSec: s.t.utterances[3].startSec,
      scope: 'range',
      name: '박리뷰',
    });
    // both 화자 2 rows are in the range: promoted to a whole rename, every signal follows
    expect(await speakersOf(s)).toEqual(['박리뷰', '박리뷰', '박리뷰']);
  });

  it('a Clova import: a whole rename renames every signal, a per-block result follows the rows', async () => {
    const whole = await seed();
    await applyClovaSpeakers(whole.deps, await previewClovaSpeakers(whole.deps, whole.meetingPath, clovaOf(['김하늘', '이준', '김하늘', '이준', '김하늘'])));
    expect(await speakersOf(whole)).toEqual(['이준', '이준', '이준']);

    const split = await seed();
    const rs = await applyClovaSpeakers(split.deps, await previewClovaSpeakers(split.deps, split.meetingPath, clovaOf(['김하늘', '김하늘', '이준', '이준', '박서준'])));
    expect(await speakersOf(split)).toEqual(['김하늘', '이준', '화자 2']);
    // the import's undo record covers the signal note too
    await undoRecorded(split.vault, rs.undo!);
    expect(await speakersOf(split)).toEqual(['화자 2', '화자 2', '화자 2']);
  });

  it('a People rename reaches the signals and the reviewer notes; its undo restores them', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, { '화자 2': '박리뷰' });
    expect(await speakersOf(s)).toEqual(['박리뷰', '박리뷰', '박리뷰']);
    const r = await applyPersonRename(s.deps, await previewPersonRename(s.deps, '박리뷰', '박서준'));
    expect(r.failed).toEqual([]);
    expect(await speakersOf(s)).toEqual(['박서준', '박서준', '박서준']);
    expect(s.vault.get(reviewerNotePath(ROOT, '박서준'))).toContain('출시 일정');
    expect(s.vault.get(reviewerNotePath(ROOT, '박리뷰'))).toContain('지금은 이 리뷰어의 리뷰 신호가 없습니다');
    await undoRecorded(s.vault, r.undo!);
    expect(await speakersOf(s)).toEqual(['박리뷰', '박리뷰', '박리뷰']);
    expect(s.vault.get(reviewerNotePath(ROOT, '박리뷰'))).toContain('출시 일정');
  });
});

describe('re-summarize and the review stage', () => {
  it('a re-summary of a summarized meeting makes no review call and leaves the signal note as it is', async () => {
    const s = await seed();
    expect(signalCalls(s)).toBe(1);
    const before = s.vault.get(signalNotePath(ROOT, s.name));
    const r = await resummarizeMeeting(s.deps, s.meetingPath);
    expect(r.final.summaryError).toBeNull();
    expect(signalCalls(s)).toBe(1);
    expect(s.vault.get(signalNotePath(ROOT, s.name))).toBe(before);
  });

  it('a re-summary of a meeting whose summary had failed runs the review stage once', async () => {
    let fail = true;
    // an answer the summarizer rejects (a model output error), then a good one
    const r = routeLlm({ signals: () => EXTRACTION, summary: () => (fail ? { nonsense: true } : rawSummaryJson()) });
    const made = makeDeps(r.llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: [] } });
    const res = await processPastedTranscript(made.deps, {
      text: PLUGIN_TEXT.join('\n\n'),
      title: '구간회의',
      project: '알파',
      attendees: [],
      startedAt: new Date(2026, 10, 30, 14, 0, 0),
    });
    expect(res.final.summaryError).not.toBeNull();
    expect(r.names().filter((n) => n === 'review_signals').length).toBe(0);
    fail = false;
    const rr = await resummarizeMeeting(made.deps, res.notePath);
    expect(rr.final.summaryError).toBeNull();
    expect(r.names().filter((n) => n === 'review_signals').length).toBe(1);
  });
});

describe('meeting kind and the review stage', () => {
  it('the kind and the reviewer titles of the kinds rules reach the extraction prompt; the kind is on the signal note', async () => {
    const s = await seed();
    const req = s.calls.find((c) => c.jsonSchema?.name === 'review_signals')!;
    const text = userText(req);
    expect(text).toContain('<meeting_kind>그룹장 리뷰</meeting_kind>');
    expect(text).toContain('- 박리뷰 상무: reviewer title "상무" (kind 그룹장 리뷰)');
    expect(kindOnNote(s)).toBe('그룹장 리뷰');
  });

  it('a kind change follows on the signal note, and its undo restores it', async () => {
    const s = await seed();
    const r = await changeMeetingKind(s.deps, s.meetingPath, '내부회의');
    expect(kindOnNote(s)).toBe('내부회의');
    expect(r.written).toContain(signalNotePath(ROOT, s.name));
    await undoRecorded(s.vault, r.undo!);
    expect(kindOnNote(s)).toBe('그룹장 리뷰');
  });

  it('extraction still runs for a meeting without reviewer titles (no hint tags then)', async () => {
    const s = await seed([]);
    expect(signalCalls(s)).toBe(1);
    const text = userText(s.calls.find((c) => c.jsonSchema?.name === 'review_signals')!);
    expect(text).not.toContain('<role_hints>');
    expect((await readSignalNote(s.vault, ROOT, s.name))!.signals.length).toBe(3);
  });

  it('reviewKindContext: first matching kind per person, the user is never a reviewer, fallback kinds give no title', () => {
    const kinds = parseKinds(null).kinds;
    const ev = kindEvidenceFromNames(['김하늘 팀장', '이준 상무', '화자3'], ['박구름 파트장', '이준 상무']);
    const k = reviewKindContext(kinds, ev, ['김하늘'], '팀장 리뷰');
    expect(k).toEqual({
      meetingKind: '팀장 리뷰',
      reviewers: [
        { name: '이준 상무', title: '상무', kind: '그룹장 리뷰' },
        { name: '박구름 파트장', title: '파트장', kind: '파트장 리뷰' },
      ],
      own: ['김하늘 팀장'],
    });
    const hints = renderKindHints(k);
    expect(hints).toContain('- 김하늘 팀장: the user');
    expect(renderKindHints(EMPTY_KIND_CONTEXT)).toBe('');
    const base = { meetingNote: 'm', title: 't', project: 'p', date: '2026-11-30', summaryText: 's', transcriptText: 'x', knownCriteria: [] };
    expect(buildExtractUser(base)).toBe(buildExtractUser({ ...base, kindContext: EMPTY_KIND_CONTEXT }));
    expect(buildExtractUser({ ...base, kindContext: k })).toContain('<role_hints>');
  });
});
