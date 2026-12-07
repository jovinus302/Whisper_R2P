/**
 * Regression: a device run left a new meeting's review signal note as a 0-byte file with no warning. Intelligence
 * notes are never written blank or without their block, a write the adapter left empty is retried and else reported,
 * and a blank note reads as missing so the backfill repairs it. Invented content only.
 */
import { describe, expect, it } from 'vitest';
import { assignSpeakers, loadMeeting, processPastedTranscript, resummarizeMeeting } from '../../src/app';
import { previewReviewBackfill, runReviewBackfill } from '../../src/app/review';
import { ensureProjectNote } from '../../src/context/projectStore';
import { REVIEW_BLOCK, isBlankNote, readSignalNote, readSignalNotes, writeFile } from '../../src/review';
import { VaultWriteError, insightNotePath, parseFrontmatter, signalNotePath } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeDeps } from '../app/helpers';
import { idsIn, insightsJson, routeLlm, userText } from './helpers';

const ROOT = 'R2P';
const TEXT = ['화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.', '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.'].join('\n\n');
const EXTRACTION = {
  speakers: [{ label: '화자 2', role: 'reviewer' }],
  signals: [{ speaker: '화자 2', kind: 'direction', statement: '베타 출시를 미뤄라', criterion: '출시 일정', scope: 'general', quote: '베타 출시는 1월로 가야 합니다', timestamp: '00:01:10' }],
  new_criteria: [{ name: '출시 일정', definition: '출시 일정이 현실적인가' }],
};

/** Writes land after a tick, the file is empty meanwhile (as on a mobile adapter); overlapping access is recorded. */
class SlowVault extends FakeVault {
  inflight = new Map<string, number>();
  overlaps: string[] = [];
  /** Return true to leave this write's file empty (the adapter "truncated" it). */
  truncate: (path: string) => boolean = () => false;
  async write(path: string, content: string): Promise<void> {
    if (this.inflight.get(path)) this.overlaps.push(`write ${path}`);
    this.inflight.set(path, (this.inflight.get(path) ?? 0) + 1);
    this.files.set(path, '');
    await new Promise((r) => setTimeout(r, 1));
    await super.write(path, this.truncate(path) ? '' : content);
    this.inflight.set(path, (this.inflight.get(path) ?? 1) - 1);
  }
  async read(path: string): Promise<string | null> {
    if (this.inflight.get(path)) this.overlaps.push(`read ${path}`);
    return super.read(path);
  }
}

/** One recording processed into a project that is not mine, with one "my project" (the device case). */
async function processInto(vault: FakeVault) {
  const r = routeLlm({
    signals: () => EXTRACTION,
    insights: (req) =>
      insightsJson({ insights: [{ ...(insightsJson().insights as Record<string, unknown>[])[0], signal_ids: idsIn(userText(req).split('<other_review_signals')[1] ?? '') }] }),
  });
  const made = makeDeps(r.llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: ['베타'] } }, vault);
  await ensureProjectNote(vault, ROOT, '베타', made.deps.now());
  await ensureProjectNote(vault, ROOT, '알파', made.deps.now());
  // auto title (empty title), generic speakers: the summary names the meeting, the kind is decided in the pipeline
  const res = await processPastedTranscript(made.deps, { text: TEXT, title: '', project: '알파', attendees: [], startedAt: new Date(2026, 10, 30, 14, 0, 0) });
  const { doc } = await loadMeeting(made.deps, res.notePath);
  return { ...made, ...r, res, name: doc.name, sig: signalNotePath(ROOT, doc.name) };
}

const hasBlock = (text: string | undefined): boolean => !!text && text.includes(`<!-- r2p:begin ${REVIEW_BLOCK.signals} -->`);

describe('the signal note is never left blank', () => {
  it('full flow (auto title, kind, radar of my project, naming -> kind re-rule, re-summary): full notes, no overlapping access', async () => {
    const vault = new SlowVault();
    const s = await processInto(vault);
    expect(hasBlock(vault.files.get(s.sig))).toBe(true);
    expect(vault.get(insightNotePath(ROOT, '베타'))).toContain(s.name);
    // naming the speakers: signal rename, then the rules re-decide the kind (all names known -> fallback kind)
    await assignSpeakers(s.deps, s.res.notePath, { '화자 1': '김하늘', '화자 2': '박리뷰' });
    const fm = (await loadMeeting(s.deps, s.res.notePath)).doc.frontmatter;
    expect(fm.meetingKind).toBe('내부회의');
    expect(parseFrontmatter(vault.get(s.sig)).data['meeting_kind']).toBe('내부회의');
    await resummarizeMeeting(s.deps, s.res.notePath);
    expect(hasBlock(vault.files.get(s.sig))).toBe(true);
    expect((await readSignalNote(vault, ROOT, s.name))!.signals.map((x) => x.speaker)).toEqual(['박리뷰']);
    expect(vault.overlaps).toEqual([]);
    expect([...vault.files.entries()].filter(([, c]) => c === '').map(([p]) => p)).toEqual([]);
  });

  it('a write the adapter leaves empty is written again; one that stays empty is a stage warning, not a silent 0-byte note', async () => {
    const once = new SlowVault();
    let first = true;
    once.truncate = (p) => p.includes('(리뷰 신호)') && (first ? !(first = false) : false);
    const a = await processInto(once);
    expect(hasBlock(once.files.get(a.sig))).toBe(true);

    const always = new SlowVault();
    always.truncate = (p) => p.includes('(리뷰 신호)');
    const b = await processInto(always);
    expect(b.res.final.warnings.some((w) => w.includes('리뷰 신호 분석 실패') && w.includes('(리뷰 신호).md'))).toBe(true);
    // the stage stopped there: no radar entry points at a note that is not there
    expect(always.files.has(insightNotePath(ROOT, '베타'))).toBe(false);
  });

  it('writeFile refuses blank or block-less content and keeps the old file', async () => {
    const vault = new FakeVault({ 'R2P/x.md': 'old' });
    await expect(writeFile(vault, 'R2P/x.md', '  \n', [])).rejects.toBeInstanceOf(VaultWriteError);
    await expect(writeFile(vault, 'R2P/x.md', '---\ntype: review-signals\n---\n', [], REVIEW_BLOCK.signals)).rejects.toBeInstanceOf(VaultWriteError);
    expect(vault.get('R2P/x.md')).toBe('old');
    expect(isBlankNote('')).toBe(true);
    expect(isBlankNote(null)).toBe(false);
  });

  it('a 0-byte signal note reads as missing, is offered by the backfill, and the backfill writes it again', async () => {
    const vault = new FakeVault();
    const s = await processInto(vault);
    vault.files.set(s.sig, '');
    expect(await readSignalNote(vault, ROOT, s.name)).toBeNull();
    expect((await readSignalNotes(vault, ROOT)).warnings.some((w) => w.includes('비어 있어'))).toBe(true);
    const item = (await previewReviewBackfill(s.deps)).find((x) => x.name === s.name)!;
    expect(item.hasSignals).toBe(false);
    expect(item.skip).toBeNull();
    const r = await runReviewBackfill(s.deps, [item.path]);
    expect(r.failed).toEqual([]);
    expect(hasBlock(vault.files.get(s.sig))).toBe(true);
  });
});
