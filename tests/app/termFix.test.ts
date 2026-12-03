import { describe, expect, it } from 'vitest';
import {
  applyGlossaryBackfill,
  fixTermsInMeeting,
  loadGlossary,
  loadMeeting,
  previewGlossaryBackfill,
  previewTermFix,
  processPastedTranscript,
  undoRecorded,
} from '../../src/app';
import { patchFrontmatter } from '../../src/vault/yaml';
import { rawSummaryJson } from '../llm/fixtures';
import { makeDeps, routingLlm } from './helpers';

const RULES = [{ wrong: '알투피', right: 'R2P' }];

const summary = () =>
  rawSummaryJson({
    topics: [{ title: '알투피 출시', timestamps: ['00:01:10'], points: [{ speaker: '화자 2', text: '알투피 베타는 1월', timestamps: ['00:01:10'] }] }],
    decisions: [{ text: '알투피 베타는 1월로 한다', decided_by: '화자 2', timestamps: ['00:01:10'] }],
    action_items: [{ task: '알투피 초안 정리', owner: '화자 1', owner_inferred: false, due: '2026-12-04', timestamps: ['00:03:20'] }],
    summary: ['알투피 베타를 1월로 정했다.'],
    meeting_title: '알투피 일정 점검',
  });

async function seed() {
  const made = makeDeps(routingLlm({ summary }).llm);
  const res = await processPastedTranscript(made.deps, {
    text: [
      '화자 1 00:05\n알투피 일정부터 확인하겠습니다 오늘은.',
      '화자 2 01:10\n알투피에서 베타 출시는 1월로 가야 합니다 정말로.',
      '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
    ].join('\n\n'),
    title: '',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  return { ...made, meetingPath: res.notePath };
}

const snapshot = (files: Map<string, string>): Map<string, string> => new Map(files);
const projectPathOf = (files: Map<string, string>): string | undefined => [...files.keys()].find((k) => k.includes('Projects') && k.endsWith('알파.md'));

describe('fixTermsInMeeting', () => {
  it('preview is read-only and its counts match what apply changes', async () => {
    const s = await seed();
    const snap = snapshot(s.vault.files);
    const p = await previewTermFix(s.deps, s.meetingPath, RULES);
    expect(s.vault.files).toEqual(snap);
    expect(p.transcript).toBe(2);
    expect(p.total).toBeGreaterThan(p.transcript);
    expect(p.perRule).toHaveLength(1);
    expect(p.perRule[0].count).toBe(p.total);
    const r = await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    expect(r.transcript).toBe(p.transcript);
    expect(r.summary).toBe(p.summary);
    expect(r.project).toBe(p.project);
    expect(r.total).toBe(p.total);
    expect((await previewTermFix(s.deps, s.meetingPath, RULES)).total).toBe(0);
  });

  it('changes transcript text only, plus this meeting notes', async () => {
    const s = await seed();
    const before = await loadMeeting(s.deps, s.meetingPath);
    await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    const after = await loadMeeting(s.deps, s.meetingPath);
    expect(after.transcript!.utterances.map((u) => [u.startSec, u.speaker])).toEqual(before.transcript!.utterances.map((u) => [u.startSec, u.speaker]));
    expect(after.transcript!.utterances[0].text).toContain('R2P 일정부터');
    expect(after.transcript!.utterances[1].text).toContain('R2P에서');
    const note = s.vault.get(s.meetingPath);
    expect(note).toContain('R2P 베타를 1월로 정했다');
    expect(note).toMatch(/term_fixes:/);
    expect(note).toContain('알투피 → R2P');
    const pp = projectPathOf(s.vault.files);
    if (pp) {
      expect(s.vault.get(pp)).toContain('R2P 초안 정리');
      expect(s.vault.get(pp)).toContain('R2P 베타는 1월로 한다');
    }
  });

  it('leaves lines of another meeting alone', async () => {
    const s = await seed();
    const pp = projectPathOf(s.vault.files);
    if (!pp) return;
    s.vault.files.set(pp, s.vault.get(pp) + '\n- 알투피 다른 회의 메모 (출처 [[other meeting]])\n');
    await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    expect(s.vault.get(pp)).toContain('알투피 다른 회의 메모');
  });

  it('edits utterance lines in place: extra frontmatter, text above the first header and embeds stay byte-exact (M1)', async () => {
    const s = await seed();
    const { doc } = await loadMeeting(s.deps, s.meetingPath);
    const tp = doc.transcriptPath!;
    const orig = s.vault.get(tp);
    const extra = orig
      .replace('type: transcript\n', 'type: transcript\ntags: [내메모]\n')
      .replace(/\n\*\*\[00:00:05\]/, '\n내가 적은 메모 알투피\n![[rec.m4a]]\n\n**[00:00:05]');
    expect(extra).not.toBe(orig);
    s.vault.files.set(tp, extra);
    const r = await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    expect(r.transcript).toBe(2);
    const after = s.vault.get(tp);
    expect(after).toContain('tags: [내메모]');
    expect(after).toContain('내가 적은 메모 알투피\n![[rec.m4a]]\n');
    expect(after.replace(/R2P/g, '알투피')).toBe(extra);
    expect(after).toContain('R2P 일정부터');
  });

  it('per-rule counts come from the single pass and add up to the total (F6)', async () => {
    const s = await seed();
    const rules = [...RULES, { wrong: '베타', right: '시범판' }];
    const p = await previewTermFix(s.deps, s.meetingPath, rules);
    expect(p.perRule.map((x) => x.wrong)).toEqual(['알투피', '베타']);
    expect(p.perRule.reduce((a, x) => a + x.count, 0)).toBe(p.total);
    const r = await fixTermsInMeeting(s.deps, s.meetingPath, rules);
    expect(r.perRule.reduce((a, x) => a + x.count, 0)).toBe(r.total);
  });

  it('fixes the title', async () => {
    const s = await seed();
    const r = await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    expect(r.title).toBe('R2P 일정 점검');
  });

  it('dedupes term_fixes when applied twice', async () => {
    const s = await seed();
    await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    await fixTermsInMeeting(s.deps, s.meetingPath, RULES);
    const note = s.vault.get(s.meetingPath);
    expect(note.split('알투피 → R2P').length - 1).toBe(1);
  });

  it('remember adds a glossary entry; an invalid rule writes nothing', async () => {
    const s = await seed();
    const r = await fixTermsInMeeting(s.deps, s.meetingPath, RULES, { remember: { category: '약어' } });
    expect(r.glossary).not.toBeNull();
    const g = await loadGlossary(s.deps);
    expect(JSON.stringify(g)).toContain('알투피');

    const s2 = await seed();
    const snap = snapshot(s2.vault.files);
    await expect(fixTermsInMeeting(s2.deps, s2.meetingPath, [{ wrong: '알투피', right: '[[bad' }], { remember: { category: null } })).rejects.toThrow();
    expect(s2.vault.files).toEqual(snap);
  });

  it('undo restores every file byte-exact', async () => {
    const s = await seed();
    const snap = snapshot(s.vault.files);
    const r = await fixTermsInMeeting(s.deps, s.meetingPath, RULES, { remember: { category: null } });
    expect(r.undo).not.toBeNull();
    expect(r.undo!.files.length).toBeGreaterThan(1);
    const u = await undoRecorded(s.vault, r.undo!);
    expect(u.skipped).toEqual([]);
    for (const [k, v] of snap) expect(s.vault.files.get(k)).toBe(v);
    for (const k of s.vault.files.keys()) expect(snap.has(k)).toBe(true);
  });

  it('record:false gives no undo record', async () => {
    const s = await seed();
    expect((await fixTermsInMeeting(s.deps, s.meetingPath, RULES, { record: false })).undo).toBeNull();
  });
});

describe('glossary backfill', () => {
  it('lists meetings to fix, skips unfinished moves, applies with one undo and continues after a failure', async () => {
    const s = await seed();
    const items = await previewGlossaryBackfill(s.deps, RULES);
    const mine = items.find((i) => i.path === s.meetingPath);
    expect(mine?.preview?.total).toBeGreaterThan(0);

    const orig = s.vault.get(s.meetingPath);
    s.vault.files.set(s.meetingPath, patchFrontmatter(orig, [['moving_from', '알파']]));
    const skipped = await previewGlossaryBackfill(s.deps, RULES);
    expect(skipped.find((i) => i.path === s.meetingPath)?.skip).toContain('이동');
    s.vault.files.set(s.meetingPath, orig);

    const snap = snapshot(s.vault.files);
    const res = await applyGlossaryBackfill(s.deps, ['R2P/Meetings/없는회의.md', s.meetingPath], RULES);
    expect(res.done).toEqual([s.meetingPath]);
    expect(res.failed).toHaveLength(1);
    expect(res.undo).not.toBeNull();
    await undoRecorded(s.vault, res.undo!);
    for (const [k, v] of snap) expect(s.vault.files.get(k)).toBe(v);
  });

  it('cancel returns a partial list', async () => {
    const s = await seed();
    expect(await previewGlossaryBackfill(s.deps, RULES, undefined, { cancelled: true })).toEqual([]);
  });
});
