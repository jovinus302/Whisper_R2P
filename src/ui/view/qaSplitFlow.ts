import { Notice } from 'obsidian';
import { findSplitSuggestions, partKind, splitBlocks, suggestionDrafts, undoBlockEdits, type BatchUndo } from '../../app';
import type { MeetingDetail } from '../../app/meetingReadModel';
import { contextSpeakers } from '../../transcript/qaSplit';
import { batchNoticeText, reviewRows, speakersChanged, toSplitItems, type ReviewRow } from '../logic/qaSplit';
import { rankPeople, usageFromRows } from '../logic/personRank';
import { isUnnamedLabel } from '../logic/speakers';
import { REDO_BUSY_SPEAKERS } from '../SummaryRedoScheduler';
import { noticeError, noticeWithAction } from '../util';
import { runResummarize } from './meetingOps';
import { reviewSplits } from './QaSplitReviewModal';
import type { SplitModalInput } from './SplitBlockModal';
import type { ScreenContext } from './types';

/**
 * "나누기 제안": finds blocks where a question and another voice's answer were merged, shows the review list and
 * applies the ticked ones as one batch (one write, one undo). Outcomes go to the hidden local log.
 */
export async function runSplitSuggestions(
  ctx: ScreenContext,
  o: { meetingPath: string; detail: MeetingDetail; onStart: () => void; onDone: () => void },
): Promise<void> {
  const { detail, meetingPath } = o;
  const t = detail.transcript;
  if (!t) return;
  const host = ctx.host;
  const writing = (): boolean => {
    if (host.runner.writesVault()) {
      new Notice('다른 작업이 진행 중이라 지금은 바꿀 수 없습니다. 끝난 뒤 다시 시도해 주세요.');
      return true;
    }
    if (host.runner.isBusy() && host.runner.snapshot()?.targetPath === meetingPath) {
      new Notice('이 회의를 처리하는 중이라 지금은 화자를 바꿀 수 없습니다. 처리가 끝난 뒤 다시 시도해 주세요.');
      return true;
    }
    if (host.redo.running(meetingPath)) {
      new Notice(REDO_BUSY_SPEAKERS, 6000);
      return true;
    }
    return false;
  };
  if (writing()) return;

  const log = host.qaLog;
  const notice = new Notice('질문·답이 붙은 발언을 찾는 중…', 0);
  let res: Awaited<ReturnType<typeof findSplitSuggestions>>;
  try {
    res = await findSplitSuggestions(host.buildDeps(), meetingPath);
  } catch (e) {
    notice.hide();
    noticeError('나누기 제안을 만들지 못했습니다', e);
    return;
  }
  notice.hide();
  log.markRun(meetingPath);
  log.append(res.modelRejected);
  if (res.suggestions.length === 0) {
    new Notice(res.failed ? '지금은 찾지 못했습니다. 잠시 뒤 다시 시도해 주세요.' : '나눌 만한 곳을 찾지 못했습니다.');
    return;
  }

  const current = detail.speakers.map((s) => s.label);
  const usage = usageFromRows(host.index.rows(), { now: new Date(), project: detail.doc.frontmatter.project ?? null, excludePath: meetingPath });
  const ranked = rankPeople({
    inMeeting: [...current.filter((l) => !isUnnamedLabel(l)), ...detail.doc.frontmatter.attendees],
    people: detail.people,
    usage,
    exclude: [],
  });
  const endOf = (index: number): number | null => t.utterances[index + 1]?.startSec ?? (t.durationSec > t.utterances[index].startSec ? t.durationSec : null);
  const rows = reviewRows(res.suggestions, current, endOf);
  const editInput = (row: ReviewRow): SplitModalInput => {
    const speakers: Record<number, string> = {};
    row.s.cuts.forEach((c, k) => (speakers[c] = row.speakers[k + 1]));
    const i = row.s.index;
    return {
      text: row.s.text,
      startSec: row.s.startSec,
      endSec: endOf(i),
      label: row.s.label,
      others: current.filter((l) => l !== row.s.label),
      ranked,
      labels: current,
      neighbour: [t.utterances[i + 1]?.speaker, t.utterances[i - 1]?.speaker].find((x) => x && x !== row.s.label) ?? null,
      initialCuts: row.s.cuts,
      initialSpeakers: speakers,
    };
  };

  const result = await reviewSplits(ctx.host.app, rows, editInput);
  const meetingSpeakers = [...new Set(t.utterances.map((u) => u.speaker).filter((x): x is string => !!x))];
  const kindsOf = (r: ReviewRow) => {
    const c = contextSpeakers(t.utterances, r.s.index);
    return r.speakers.map((sp, j) => (j === 0 ? ('kept-original' as const) : partKind(sp, { label: r.s.label, prev: c.prev, next: c.next, existing: meetingSpeakers, generic: isUnnamedLabel })));
  };
  const drafts = (r: ReviewRow, outcome: 'applied' | 'rejected' | 'cancelled' | 'skipped-stale') =>
    suggestionDrafts(r.s, outcome, meetingPath, { preticked: r.preticked, speakerChanged: speakersChanged(r), finalKinds: kindsOf(r) });
  if (!result.apply || writing()) {
    log.append(result.rows.flatMap((r) => drafts(r, 'cancelled')));
    return;
  }
  log.append(result.rows.filter((r) => !r.checked).flatMap((r) => drafts(r, 'rejected')));

  o.onStart();
  try {
    const r = await splitBlocks(host.buildDeps(), meetingPath, toSplitItems(result.rows));
    const ticked = result.rows.filter((x) => x.checked);
    log.link(r.undo, log.append(ticked.filter((x) => r.appliedIndices.includes(x.s.index)).flatMap((x) => drafts(x, 'applied'))));
    log.append(ticked.filter((x) => !r.appliedIndices.includes(x.s.index)).flatMap((x) => drafts(x, 'skipped-stale')));
    const undo = async (u: BatchUndo, notify: boolean): Promise<void> => {
      if (writing()) return;
      o.onStart();
      try {
        await undoBlockEdits(host.buildDeps(), meetingPath, u);
        log.undone(u);
        new Notice('되돌렸습니다.');
        if (notify) await host.redo.notify(meetingPath, 'row');
      } catch (e) {
        noticeError('되돌리지 못했습니다', e);
      }
      o.onDone();
    };
    noticeWithAction(batchNoticeText(r.applied, r.skipped) + (r.warnings.length > 0 ? ` ${r.warnings.join(' ')}` : ''), '되돌리기', () => void undo(r.undo, r.speakersChanged), 10000);
    const scheduled = r.speakersChanged ? await host.redo.notify(meetingPath, 'row') : false;
    if (r.summaryStale && !scheduled) {
      noticeWithAction('요약은 이전 화자 기준으로 만들어졌습니다.', '요약 다시 만들기', () => void runResummarize(host, meetingPath, o.onDone), 10000);
    }
  } catch (e) {
    noticeError('나누지 못했습니다', e);
  }
  o.onDone();
}
