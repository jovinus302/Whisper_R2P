import { describe, expect, it } from 'vitest';
import { InvalidInputError, normalizeMinutesText, parseTranscriptNote, minutesText, patchFrontmatter } from '../../src/vault';
import { applyPersonRename, previewPersonRename } from '../../src/app';
import { undoRecorded } from '../../src/app/undo';
import { kindChangeLine, renamePreviewLine } from '../../src/ui/logic/people';
import { ensureKindsNote } from '../../src/app/meetingKind';
import { checkSummaryRedo, loadMeeting, previewReviewBackfill, processImportedMinutes, resummarizeMeeting, runReviewBackfill } from '../../src/app';
import { MINUTES_FIXTURE, rawMinutesJson } from '../llm/fixtures';
import { makeDeps, routingLlm } from './../app/helpers';
import type { FakeBehavior } from './../app/helpers';

const base = { title: '', attendees: [] as string[], date: '2026-03-05' };

function setup(b: FakeBehavior = {}, over: Parameters<typeof makeDeps>[1] = {}) {
  const r = routingLlm(b);
  const made = makeDeps(r.llm, { saveTranscript: false, ...over });
  return { ...made, ...r };
}

describe('processImportedMinutes', () => {
  it('restructures: markers, name without time, transcript written, project roll-up, no people for roles', async () => {
    const s = setup();
    const res = await processImportedMinutes(s.deps, { ...base, text: MINUTES_FIXTURE, titleAuto: true, project: '알파', mode: 'restructure' });
    expect(s.count.minutes).toBe(1);
    expect(s.count.summary).toBe(0);
    const m = await loadMeeting(s.deps, res.notePath);
    const raw = s.vault.files.get(res.notePath) as string;
    expect(raw).toContain('source_kind: minutes');
    expect(raw).toContain('transcription: "import:minutes"');
    expect(raw).not.toMatch(/^start:/m);
    expect(raw).not.toContain('summary_speakers');
    expect(res.notePath).toMatch(/2026-03-05 [^0-9]/);
    expect(m.doc.canonical?.origin).toMatchObject({ kind: 'pipeline', source: 'minutes' });
    expect(raw).toContain('가져온 회의록 정리');
    expect(m.doc.frontmatter.attendees).toEqual([]);
    expect([...s.vault.files.keys()].filter((k) => /People\//.test(k))).toEqual([]);
    // transcript note exists although saveTranscript is off, original byte-exact
    expect(m.transcript).not.toBeNull();
    expect(minutesText(m.transcript!)).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    const tp = [...s.vault.files.keys()].find((k) => k.includes('/Transcripts/')) as string;
    expect(minutesText(parseTranscriptNote(s.vault.files.get(tp) as string))).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    const proj = s.vault.files.get('R2P/Projects/알파/알파.md') as string;
    expect(proj).toContain('범위 문서');
    expect(proj).toContain(m.doc.name);
  });

  it('attendees from the attendee line are confirmed, not inferred', async () => {
    const text = `참석자: 가나다, 라마바 (기획팀)\n\n${MINUTES_FIXTURE}`;
    const s = setup({ minutes: () => rawMinutesJson({ attendees_detected: ['가나다', '라마바'], new_people: ['가나다', '라마바'] }) });
    const res = await processImportedMinutes(s.deps, { ...base, text, mode: 'restructure', project: '알파' });
    const fm = (await loadMeeting(s.deps, res.notePath)).doc.frontmatter;
    expect(fm.attendees).toEqual(['가나다', '라마바']);
    expect(fm.attendeesInferred).toBe(false);
  });

  it('failure writes nothing', async () => {
    const s = setup({ minutes: () => new Error('boom') });
    const before = [...s.vault.files.keys()].filter((k) => !k.includes('/_') ).length;
    await expect(processImportedMinutes(s.deps, { ...base, text: MINUTES_FIXTURE, mode: 'restructure', project: '알파' })).rejects.toBeTruthy();
    expect([...s.vault.files.keys()].some((k) => k.includes('/Meetings/') || k.includes('/Transcripts/'))).toBe(false);
    void before;
  });

  it('verbatim: no model call, canonical is the original, project link, 미분류 without a project', async () => {
    const s = setup();
    const res = await processImportedMinutes(s.deps, { ...base, text: MINUTES_FIXTURE, mode: 'verbatim', project: '알파' });
    expect(s.calls).toHaveLength(0);
    const m = await loadMeeting(s.deps, res.notePath);
    expect(m.doc.canonical?.markdown).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    expect(m.doc.canonical?.origin).toMatchObject({ source: 'minutes', mode: 'verbatim' });
    expect(s.vault.files.get('R2P/Projects/알파/알파.md')).toContain(m.doc.name);
    const s2 = setup();
    const r2 = await processImportedMinutes(s2.deps, { ...base, text: MINUTES_FIXTURE, mode: 'verbatim' });
    expect(s2.calls).toHaveLength(0);
    expect((await loadMeeting(s2.deps, r2.notePath)).doc.frontmatter.project).toBe('Unsorted');
  });

  it('short text becomes verbatim with a warning; too long throws and writes nothing', async () => {
    const s = setup();
    const r = await processImportedMinutes(s.deps, { ...base, text: '짧은 메모', title: '메모', mode: 'restructure' });
    expect(s.calls).toHaveLength(0);
    expect(r.parseWarnings.join()).toContain('원문 그대로');
    const s2 = setup();
    await expect(processImportedMinutes(s2.deps, { ...base, text: '가'.repeat(120_001), mode: 'restructure' })).rejects.toBeInstanceOf(InvalidInputError);
    expect(s2.vault.files.size).toBe(0);
  });

  it('re-summarize: restructure from the note; verbatim becomes structured; no auto redo; review skipped', async () => {
    const s = setup({}, { reviewIntel: { enabled: true, myProjects: [] } });
    const v = await processImportedMinutes(s.deps, { ...base, text: MINUTES_FIXTURE, mode: 'verbatim', project: '알파' });
    const before = s.count.advice;
    const r = await resummarizeMeeting(s.deps, v.notePath);
    expect(s.count.minutes).toBe(1);
    expect(s.count.summary).toBe(0);
    expect(s.count.advice).toBe(before);
    const m = await loadMeeting(s.deps, v.notePath);
    expect(m.doc.canonical?.origin).toMatchObject({ source: 'minutes' });
    expect((m.doc.canonical?.origin as { mode?: string }).mode).toBeUndefined();
    expect(m.doc.history).toHaveLength(1);
    expect(m.doc.history[0].previous.markdown).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    expect(r.final.summaryError).toBeNull();
    expect(checkSummaryRedo(m.doc, m.transcript, true)).toMatchObject({ auto: false });
    const prev = await previewReviewBackfill(s.deps);
    expect(prev[0].skip).toContain('가져온 회의록');
    const run = await runReviewBackfill(s.deps, [v.notePath]);
    expect(run.done).toEqual([]);
    expect(run.failed[0].reason).toContain('가져온 회의록');
  });

  it('role map is stored, reaches the prompt, and is reused by a re-summary; original untouched', async () => {
    const seen: string[] = [];
    const s = setup({ minutes: () => rawMinutesJson() });
    const orig = s.llm.chat.bind(s.llm);
    s.llm.chat = async (req) => {
      if (req.jsonSchema?.name === 'meeting_minutes') seen.push(JSON.stringify(req.messages));
      return orig(req);
    };
    const res = await processImportedMinutes(s.deps, {
      ...base,
      text: MINUTES_FIXTURE,
      mode: 'restructure',
      project: '알파',
      attendees: ['한새봄 파트장', '서지호 상무'],
      roleMap: { PM: '한새봄 파트장', CTO: '서지호 상무' },
    });
    const raw = s.vault.files.get(res.notePath) as string;
    expect(raw).toContain('role_map:');
    expect(raw).toContain('PM=한새봄 파트장');
    const m = await loadMeeting(s.deps, res.notePath);
    expect(m.doc.frontmatter.roleMap).toEqual({ PM: '한새봄 파트장', CTO: '서지호 상무' });
    expect(m.doc.frontmatter.attendees).toEqual(['한새봄 파트장', '서지호 상무']);
    expect(seen[0]).toContain('PM = 한새봄 파트장');
    await resummarizeMeeting(s.deps, res.notePath);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('CTO = 서지호 상무');
    expect(minutesText((await loadMeeting(s.deps, res.notePath)).transcript!)).toBe(normalizeMinutesText(MINUTES_FIXTURE));
    expect([...s.vault.files.keys()].some((k) => /People\/(PM|CTO)\.md/.test(k))).toBe(false);
  });
});

describe('person rename and role_map', () => {
  async function imported(behavior: FakeBehavior = {}) {
    const seen: string[] = [];
    const s = setup({ minutes: () => rawMinutesJson(), ...behavior });
    await ensureKindsNote(s.deps);
    const orig = s.llm.chat.bind(s.llm);
    s.llm.chat = async (req) => {
      if (req.jsonSchema?.name === 'meeting_minutes') seen.push(JSON.stringify(req.messages));
      return orig(req);
    };
    const res = await processImportedMinutes(s.deps, {
      ...base,
      text: MINUTES_FIXTURE,
      mode: 'restructure',
      project: '알파',
      attendees: ['한새봄', '한새'],
      roleMap: { PM: '한새봄', CTO: '한새' },
    });
    return { ...s, seen, path: res.notePath, raw: s.vault.files.get(res.notePath) as string };
  }
  const front = (t: string) => t.slice(0, t.indexOf('\n---', 3));

  it('renames only the exact person side, counts it, keeps the style, undoes, and re-summarizes with the new name', async () => {
    const s = await imported();
    const p = await previewPersonRename(s.deps, '한새', '윤가람');
    expect(p.items).toHaveLength(1);
    expect(p.items[0].roleMap).toBe(1);
    expect(renamePreviewLine(p.items[0])).toContain('역할 지정 1');
    const r = await applyPersonRename(s.deps, p);
    expect(r.failed).toEqual([]);
    const after = s.vault.files.get(s.path) as string;
    expect(front(after)).toBe(
      front(s.raw).replace('[[한새]]', '[[윤가람]]').replace('"CTO=한새"', '"CTO=윤가람"'),
    );
    expect(front(after)).toContain('"PM=한새봄"');
    await undoRecorded(s.vault, r.undo!);
    expect(s.vault.files.get(s.path)).toBe(s.raw);

    await applyPersonRename(s.deps, p);
    await resummarizeMeeting(s.deps, s.path);
    expect(s.seen.at(-1)).toContain('CTO = 윤가람');
    expect(s.seen.at(-1)).not.toContain('CTO = 한새');
    expect(front(s.vault.files.get(s.path) as string)).toContain('"CTO=윤가람"');
  });

  it('merge into another mapped person, and a meeting that carries the name only in role_map', async () => {
    const s = await imported();
    s.vault.files.set(s.path, patchFrontmatter(s.raw, [['attendees', ['[[한새봄]]']]]));
    const p = await previewPersonRename(s.deps, '한새', '한새봄');
    expect(p.items[0]).toMatchObject({ roleMap: 1, attendee: false });
    await applyPersonRename(s.deps, p);
    const fm = (await loadMeeting(s.deps, s.path)).doc.frontmatter;
    expect(fm.roleMap).toEqual({ PM: '한새봄', CTO: '한새봄' });
    expect(fm.attendees).toEqual(['한새봄']);
  });

  it('the preview counts meetings whose automatic kind changes', async () => {
    const s = await imported();
    expect((await previewPersonRename(s.deps, '한새', '윤가람')).kindChanges).toBe(0);
    const p = await previewPersonRename(s.deps, '한새', '윤가람 상무');
    expect(p.kindChanges).toBe(1);
    expect(kindChangeLine(p)).toContain('1개');
    const before = (await loadMeeting(s.deps, s.path)).doc.frontmatter.meetingKind;
    await applyPersonRename(s.deps, p);
    expect((await loadMeeting(s.deps, s.path)).doc.frontmatter.meetingKind).not.toBe(before);
  });
});
