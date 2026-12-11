import { Menu, Notice } from 'obsidian';
import { logManualSplit, manualMergeDraft, manualReassignDraft, assignSpeakers, mergeBlockUp, splitBlock, undoBlockEdit, type BlockUndo, type SpeakerScope, type SpeakerUndo, normalizeSpeakerName, reassignSpeaker, scopeIndices, undoSpeakerReassign } from '../../app';
import type { MeetingDetail } from '../../app/meetingReadModel';
import { chooseOption, confirmModal, promptText } from '../ConfirmModal';
import { splitNoticeText } from '../logic/splitBlock';
import { flattenRanked, menuGroups, rankPeople, usageFromRows } from '../logic/personRank';
import { isUnnamedLabel, peopleTrashedText, rangeConfirmBody, reassignNoticeText, renameConfirmBody, scopeChoiceBody, scopeOptions } from '../logic/speakers';
import { formatClock } from '../logic/transcriptRows';
import { findQaCuts } from '../../transcript/qaSplit';
import { runResummarize } from './meetingOps';
import { chooseSplit } from './SplitBlockModal';
import { REDO_BUSY_SPEAKERS } from '../SummaryRedoScheduler';
import { noticeError, noticeWithAction } from '../util';
import type { ScreenContext } from './types';

const MENU_MAX = 10;

function cut(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n).trimEnd()}…` : s;
}

/** Rename one speaker label (or a wrong name) through `assignSpeakers`; surfaces its warnings. */
export function openSpeakerMenu(
  ctx: ScreenContext,
  evt: MouseEvent,
  o: { meetingPath: string; label: string; row?: { index: number; startSec: number }; detail: MeetingDetail; pickRangeEnd?: (startIndex: number, onPick: (row: { index: number; startSec: number }, evt: MouseEvent) => void) => void; onStart?: () => void; onDone: () => void },
): void {
  const { label, detail } = o;
  const app = ctx.host.app;
  if (ctx.host.redo.running(o.meetingPath)) {
    new Notice(REDO_BUSY_SPEAKERS, 6000);
    return;
  }
  const current = detail.speakers.map((s) => s.label);
  // order: people of this meeting, then the ones used most across meetings (recent / same project first), then the rest
  const usage = usageFromRows(ctx.host.index.rows(), { now: new Date(), project: detail.doc.frontmatter.project ?? null, excludePath: o.meetingPath });
  const ranked = rankPeople({
    inMeeting: [...current.filter((l) => !isUnnamedLabel(l)), ...detail.doc.frontmatter.attendees],
    people: detail.people,
    usage,
    exclude: [label],
  });
  const candidates = flattenRanked(ranked).slice(0, 300);
  const info = detail.speakers.find((s) => s.label === label);
  const sample = info?.samples[0] ?? null;

  const runBusy = (): boolean => {
    const run = ctx.host.runner;
    if (run.isBusy() && run.snapshot()?.targetPath === o.meetingPath) {
      new Notice('이 회의를 처리하는 중이라 지금은 화자를 바꿀 수 없습니다. 처리가 끝난 뒤 다시 시도해 주세요.');
      return true;
    }
    if (ctx.host.redo.running(o.meetingPath)) {
      new Notice(REDO_BUSY_SPEAKERS, 6000);
      return true;
    }
    return false;
  };

  const undo = async (u: SpeakerUndo): Promise<void> => {
    if (runBusy()) return;
    o.onStart?.();
    try {
      await undoSpeakerReassign(ctx.host.buildDeps(), o.meetingPath, u);
      ctx.host.qaLog.undone(u);
      new Notice('되돌렸습니다.');
      await ctx.host.redo.notify(o.meetingPath, 'row');
    } catch (e) {
      noticeError('되돌리지 못했습니다', e);
    }
    o.onDone();
  };

  /** Block edits rewrite the transcript at once: refuse while any run writes the vault. */
  const writing = (): boolean => {
    if (ctx.host.runner.writesVault()) {
      new Notice('다른 작업이 진행 중이라 지금은 바꿀 수 없습니다. 끝난 뒤 다시 시도해 주세요.');
      return true;
    }
    return runBusy();
  };

  const undoBlock = async (u: BlockUndo, notify: boolean): Promise<void> => {
    if (writing()) return;
    o.onStart?.();
    try {
      await undoBlockEdit(ctx.host.buildDeps(), o.meetingPath, u);
      ctx.host.qaLog.undone(u);
      new Notice('되돌렸습니다.');
      if (notify) await ctx.host.redo.notify(o.meetingPath, 'row');
    } catch (e) {
      noticeError('되돌리지 못했습니다', e);
    }
    o.onDone();
  };

  const startSplit = async (row: { index: number; startSec: number }): Promise<void> => {
    if (writing()) return;
    const t = detail.transcript;
    const u = t?.utterances[row.index];
    if (!t || !u) return;
    const next = t.utterances[row.index + 1]?.startSec ?? (t.durationSec > u.startSec ? t.durationSec : null);
    const neighbour = [t.utterances[row.index + 1]?.speaker, t.utterances[row.index - 1]?.speaker].find((x) => x && x !== label) ?? null;
    const preselected = ctx.host.settings.qaSplitSuggest ? findQaCuts(u.text).filter((c) => c.strength === 'strong').map((c) => c.at) : [];
    let confirmed: number[] = [];
    const parts = await chooseSplit(app, {
      text: u.text,
      startSec: u.startSec,
      endSec: next,
      label,
      others: current.filter((l) => l !== label),
      ranked,
      labels: current,
      neighbour,
      initialCuts: preselected,
      ...(preselected.length > 0 ? { hint: '질문·답 경계로 보이는 곳을 미리 골라 두었습니다.' } : {}),
      onConfirm: (cuts) => {
        confirmed = cuts;
      },
    });
    if (!parts || writing()) return;
    o.onStart?.();
    try {
      const r = await splitBlock(ctx.host.buildDeps(), o.meetingPath, { index: row.index, label, startSec: row.startSec, parts });
      void logManualSplit(ctx.host.qaLog, r.undo, { meeting: o.meetingPath, transcript: t, index: row.index, cuts: confirmed, preselected, parts });
      const text = splitNoticeText(label, r, parts.map((p) => p.speaker));
      noticeWithAction(text, '되돌리기', () => void undoBlock(r.undo, r.speakersChanged), 10000);
      const scheduled = r.speakersChanged ? await ctx.host.redo.notify(o.meetingPath, 'row') : false;
      if (r.summaryStale && !scheduled) {
        noticeWithAction('요약은 이전 화자 기준으로 만들어졌습니다.', '요약 다시 만들기', () => void runResummarize(ctx.host, o.meetingPath, o.onDone), 10000);
      }
    } catch (e) {
      noticeError('나누지 못했습니다', e);
    }
    o.onDone();
  };

  const startMerge = async (row: { index: number; startSec: number }): Promise<void> => {
    if (writing()) return;
    o.onStart?.();
    try {
      const mt = detail.transcript;
      const r = await mergeBlockUp(ctx.host.buildDeps(), o.meetingPath, { index: row.index, label, startSec: row.startSec });
      if (mt) {
        void manualMergeDraft(ctx.host.qaLog, { meeting: o.meetingPath, transcript: mt, index: row.index })
          .then((d) => ctx.host.qaLog.link(r.undo, ctx.host.qaLog.append([d])))
          .catch(() => undefined);
      }
      noticeWithAction('위 구간과 합쳤습니다.', '되돌리기', () => void undoBlock(r.undo, false), 10000);
    } catch (e) {
      noticeError('합치지 못했습니다', e);
    }
    o.onDone();
  };

  const applyRow = async (name: string, row: { index: number; startSec: number }, end?: { index: number; startSec: number }): Promise<void> => {
    const n = normalizeSpeakerName(name);
    if (n === '' || n === label) return;
    if (runBusy()) return;
    const t = detail.transcript;
    if (!t) return;
    let scope: SpeakerScope | null;
    if (end) {
      const count = scopeIndices(t, row.index, 'range', end.index).length;
      const [a, b] = row.index <= end.index ? [row, end] : [end, row];
      const ok = await confirmModal(app, {
        title: `‘${label}’ → ‘${n}’`,
        body: rangeConfirmBody({ label, name: n, from: formatClock(a.startSec), to: formatClock(b.startSec), count }) + (current.includes(n) ? `
‘${n}’은(는) 이미 이 회의의 화자라서, 바꾼 발언은 ‘${n}’의 발언이 됩니다.` : ''),
        ok: `${count}개 바꾸기`,
        cancel: '취소',
      });
      scope = ok ? 'range' : null;
    } else scope = await chooseOption(app, {
      title: `‘${label}’ → ‘${n}’`,
      body: scopeChoiceBody(n, current),
      options: scopeOptions({
        label,
        name: n,
        timeLabel: formatClock(row.startSec),
        fromHere: scopeIndices(t, row.index, 'fromHere').length,
        all: scopeIndices(t, row.index, 'all').length,
      }).map((x) => ({ value: x.scope, title: x.title, detail: x.detail, cta: x.cta })),
      cancel: '취소',
    });
    if (scope === null) return;
    o.onStart?.();
    try {
      const r = await reassignSpeaker(ctx.host.buildDeps(), o.meetingPath, {
        fromIndex: row.index,
        label,
        startSec: row.startSec,
        scope,
        name: n,
        ...(end ? { toIndex: end.index } : {}),
      });
      try {
        if (r.changed.length > 0) ctx.host.qaLog.link(r.undo ?? {}, ctx.host.qaLog.append([manualReassignDraft({ meeting: o.meetingPath, transcript: t, scope: r.scope, changed: r.changed, from: label, to: n })]));
      } catch {
        /* the log never gets in the way */
      }
      const promoted = r.scope === 'all' && scope !== 'all' && r.changed.length > 0;
      const text =
        reassignNoticeText(label, n, r) +
        (promoted ? ` 남은 ‘${label}’ 발언이 없어 회의·프로젝트 노트의 표기도 함께 바꿨습니다.` : '') +
        peopleTrashedText(r.peopleTrashed);
      const u = r.undo;
      if (u) noticeWithAction(text, '되돌리기', () => void undo(u), 10000);
      else new Notice(text, r.warnings.length > 0 || promoted ? 10000 : undefined);
      const scheduled = r.changed.length > 0 ? await ctx.host.redo.notify(o.meetingPath, 'row') : false;
      if (r.summaryStale && !scheduled) {
        noticeWithAction('요약은 이전 화자 기준으로 만들어졌습니다.', '요약 다시 만들기', () => void runResummarize(ctx.host, o.meetingPath, o.onDone), 10000);
      }
    } catch (e) {
      noticeError('이름을 바꾸지 못했습니다', e);
    }
    o.onDone();
  };

  const apply = async (name: string, end?: { index: number; startSec: number }): Promise<void> => {
    if (o.row) return applyRow(name, o.row, end);
    const n = name.trim();
    if (n === '' || n === label) return;
    const sampleLine = sample ? `\n\n발언 예: [${formatClock(sample.startSec)}] ${cut(sample.text, 80)}` : '';
    const ok = await confirmModal(app, {
      title: '화자 이름 바꾸기',
      body: renameConfirmBody(label, n, current) + sampleLine,
      ok: '바꾸기',
      cancel: '취소',
    });
    if (!ok) return;
    o.onStart?.();
    try {
      const r = await assignSpeakers(ctx.host.buildDeps(), o.meetingPath, { [label]: n });
      try {
        const t = detail.transcript;
        const changed = t ? t.utterances.flatMap((x, i) => (x.speaker === label ? [i] : [])) : [];
        if (t && changed.length > 0 && Object.keys(r.renamed).length > 0) ctx.host.qaLog.append([manualReassignDraft({ meeting: o.meetingPath, transcript: t, scope: 'rename', changed, from: label, to: n })]);
      } catch {
        /* the log never gets in the way */
      }
      const base =
        (Object.keys(r.renamed).length === 0 ? '바꿀 이름이 없습니다.' : `화자 이름을 바꿨습니다. ‘${label}’ → ‘${n}’`) +
        peopleTrashedText(r.peopleTrashed);
      new Notice(r.warnings.length > 0 ? `${base} ${r.warnings.join(' ')}` : base, r.warnings.length > 0 || r.peopleTrashed.length > 0 ? 10000 : undefined);
      if (Object.keys(r.renamed).length > 0) await ctx.host.redo.notify(o.meetingPath, 'row');
    } catch (e) {
      noticeError('이름을 바꾸지 못했습니다', e);
    }
    o.onDone();
  };

  const rowText = o.row ? detail.transcript?.utterances[o.row.index]?.text ?? '' : '';
  const showMenu = (evt: MouseEvent, end?: { index: number; startSec: number }): void => {
  const m = new Menu();
  if (o.row && end) {
    const [a, b] = o.row.index <= end.index ? [o.row.startSec, end.startSec] : [end.startSec, o.row.startSec];
    m.addItem((i) => i.setTitle(`‘${label}’ · ${formatClock(a)} ~ ${formatClock(b)} 구간`).setDisabled(true));
  } else if (o.row) {
    m.addItem((i) => i.setTitle(`‘${label}’ · ${formatClock(o.row!.startSec)} 발언`).setDisabled(true));
    if (rowText !== '') m.addItem((i) => i.setTitle(cut(rowText.replace(/\s+/g, ' '), 48)).setDisabled(true));
  } else {
    m.addItem((i) => i.setTitle(`‘${label}’ ${isUnnamedLabel(label) ? '이름 지정' : '이름 바꾸기'}`).setDisabled(true));
    if (sample) m.addItem((i) => i.setTitle(`[${formatClock(sample.startSec)}] ${cut(sample.text, 48)}`).setDisabled(true));
  }
  const others = current.filter((l) => l !== label);
  const shown = menuGroups(ranked, { first: o.row ? others : [], max: MENU_MAX });
  shown.forEach((g, gi) => {
    if (shown.length > 1) {
      if (gi > 0) m.addSeparator();
      m.addItem((i) => i.setTitle(g.title).setDisabled(true));
    }
    for (const name of g.names) {
      const merge = current.includes(name);
      const suffix = o.row ? ' (이 회의 화자)' : ' (이 회의의 다른 화자와 합치기)';
      const icon = merge ? (o.row ? 'user-check' : 'merge') : 'user';
      m.addItem((i) =>
        i
          .setTitle(merge ? `${name}${suffix}` : name)
          .setIcon(icon)
          .onClick(() => void apply(name, end)),
      );
    }
  });
  if (shown.length > 0) m.addSeparator();
  m.addItem((i) =>
    i.setTitle('직접 입력…').setIcon('pencil').onClick(() => {
      void promptText(app, {
        title: `‘${label}’ 이름`,
        placeholder: '예: 김하늘',
        ok: '다음',
        suggestions: candidates,
      }).then((v) => (v ? apply(v, end) : undefined));
    }),
  );
  if (end) {
    m.showAtMouseEvent(evt);
    return;
  }
  if (o.row) {
    const row = o.row;
    const t = detail.transcript;
    m.addItem((i) => i.setTitle('나누기…').setIcon('scissors').onClick(() => void startSplit(row)));
    if (t && row.index > 0 && t.utterances[row.index - 1]?.speaker === label) {
      m.addItem((i) => i.setTitle('위 구간과 합치기').setIcon('merge').onClick(() => void startMerge(row)));
    }
  }
  const pick = o.pickRangeEnd;
  if (o.row && pick) {
    const start = o.row;
    m.addItem((i) =>
      i.setTitle('구간 선택…').setIcon('between-horizontal-start').onClick(() => {
        if (runBusy()) return;
        pick(start.index, (endRow, e) => {
          if (runBusy()) return;
          showMenu(e, endRow);
        });
      }),
    );
  }
  m.addItem((i) => i.setTitle('모든 화자 이름 지정…').setIcon('users').onClick(() => ctx.host.actions.nameSpeakers(o.meetingPath)));
  m.addItem((i) => i.setTitle('사람 목록 관리…').setIcon('contact').onClick(() => ctx.navigate({ screen: 'people' }, 'push')));
  m.showAtMouseEvent(evt);
  };
  showMenu(evt);
}
