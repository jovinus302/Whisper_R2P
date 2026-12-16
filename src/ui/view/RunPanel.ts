import { addGitSyncButton } from './gitSync';
import { Platform } from 'obsidian';
import { LlmCallError, LlmOutputError, UNSORTED_PROJECT } from '../../vault';
import { confirmModal } from '../ConfirmModal';
import { partialNext } from '../logic/errors';
import { PASTED_STEPS, STEPS, formatClock, formatDuration } from '../logic/progress';
import type { MeetingTab } from '../logic/route';
import type { RunOutcome, RunSnapshot } from '../logic/runTypes';
import {
  BACKGROUND_HINT_DESKTOP,
  BACKGROUND_HINT_MOBILE,
  countdownText,
  etaText,
  hiddenBanner,
  outageGaveUpText,
  outageText,
  outcomeHeadline,
  kindOutcomeText,
  projectOutcomeText,
  speakersPendingText,
  statusText,
} from '../logic/runView';
import { groupWrittenPaths } from '../logic/written';
import { renderError } from '../util';
import { openAssignProject } from './AssignProjectModal';
import { promptRenameMeeting } from './meetingOps';
import { textButton } from './dom';
import type { ViewHost } from './types';

export interface RunPanelHandlers {
  /** Opens a meeting in the R2P view (the panel's owner decides how: navigate, or open the view first). */
  openMeeting(path: string, tab: MeetingTab): void;
  /** Goes to the home screen (where the full card is). */
  openHome(): void;
}

function setText(el: HTMLElement | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}

/**
 * The full progress / result card. Running state is updated in place (text nodes, bar value); it is rebuilt only when the
 * kind of state changes. Used on the home screen and, as a thin view, inside the recording modal.
 */
export class RunCard {
  private key = '';
  private unsub: (() => void) | null = null;
  private disposed = false;
  private refs: {
    steps: HTMLElement[];
    status: HTMLElement;
    bar: HTMLProgressElement;
    times: HTMLElement;
    note: HTMLElement;
    banner: HTMLElement;
    outageBox: HTMLElement;
    outageLine: HTMLElement;
    outageSub: HTMLElement;
    cancel: HTMLButtonElement;
    skip: HTMLButtonElement;
    pasted: boolean;
  } | null = null;

  constructor(
    private readonly el: HTMLElement,
    private readonly host: ViewHost,
    private readonly handlers: RunPanelHandlers,
  ) {
    this.el.addClass('r2p-runcard-host');
    this.unsub = host.runner.subscribe((s) => this.render(s));
  }

  private render(s: RunSnapshot | null): void {
    if (this.disposed) return;
    if (!s) {
      this.key = '';
      this.refs = null;
      this.el.empty();
      return;
    }
    const key = s.phase === 'finished' ? `fin:${s.outcome?.type}:${s.targetPath ?? ''}:${s.outcome && 'gaps' in s.outcome ? s.outcome.gaps.length : 0}` : `run:${s.kind}`;
    if (key !== this.key) {
      this.key = key;
      this.el.empty();
      this.refs = null;
      if (s.phase === 'finished') this.buildFinished(s);
      else this.buildRunning(s);
    }
    if (s.phase !== 'finished') this.update(s);
  }

  // ---------------------------------------------------------------- running

  private buildRunning(s: RunSnapshot): void {
    const card = this.el.createDiv({ cls: 'r2p-runcard is-running', attr: { role: 'status' } });
    const head = card.createDiv({ cls: 'r2p-run-head' });
    head.createDiv({ cls: 'r2p-run-title', text: s.title });
    if (s.fileName && s.fileName !== s.title) head.createDiv({ cls: 'r2p-run-file', text: s.fileName });
    const list = card.createEl('ol', { cls: 'r2p-steps' });
    const defs = s.kind === 'recording' ? STEPS : PASTED_STEPS;
    const steps = defs.map((d) => list.createEl('li', { cls: 'r2p-step', text: d.label, attr: { 'data-step': d.id } }));
    const status = card.createDiv({ cls: 'r2p-run-status' });
    const bar = card.createEl('progress', { cls: 'r2p-bar r2p-runbar' });
    bar.max = 1;
    const times = card.createDiv({ cls: 'r2p-times' });
    const note = card.createDiv({ cls: 'r2p-run-note r2p-hidden' });
    const banner = card.createDiv({ cls: 'r2p-banner r2p-banner-warn r2p-hidden' });
    const outageBox = card.createDiv({ cls: 'r2p-banner r2p-banner-warn r2p-run-outage r2p-hidden', attr: { role: 'alert' } });
    const outageLine = outageBox.createDiv({ cls: 'r2p-run-outage-line' });
    const outageSub = outageBox.createDiv({ cls: 'r2p-hint r2p-run-outage-sub' });
    textButton(outageBox, '지금 다시 시도', () => this.host.runner.retryNow(), { cta: true, cls: 'r2p-run-retrynow' });
    card.createDiv({ cls: 'r2p-hint r2p-run-hint', text: Platform.isMobile ? BACKGROUND_HINT_MOBILE : BACKGROUND_HINT_DESKTOP });
    const actions = card.createDiv({ cls: 'r2p-run-actions' });
    const skip = textButton(actions, '건너뛰기', () => this.host.runner.skipVoice(), { cls: 'r2p-run-skipvoice r2p-hidden' });
    const cancel = textButton(actions, '중단', () => this.host.runner.cancel(), { cls: 'r2p-run-cancel' });
    this.refs = { steps, status, bar, times, note, banner, outageBox, outageLine, outageSub, cancel, skip, pasted: s.kind === 'pasted' };
  }

  private update(s: RunSnapshot): void {
    const r = this.refs;
    if (!r) return;
    const defs = r.pasted ? PASTED_STEPS : STEPS;
    const cur = defs.findIndex((d) => d.id === s.step);
    defs.forEach((d, i) => {
      const li = r.steps[i];
      li.toggleClass('is-done', i < cur);
      li.toggleClass('is-active', i === cur);
      li.toggleClass('is-pending', i > cur);
      setText(li, d.id === 'transcribe' && i === cur && s.stage === 'speakers' ? '화자 맞추기' : d.id === 'transcribe' && i === cur && s.segmentCount > 0 ? `전사 ${Math.min(s.segmentIndex + 1, s.segmentCount)}/${s.segmentCount}` : d.label);
    });
    setText(r.status, statusText(s));
    r.bar.value = s.fraction;
    setText(r.times, `경과 ${formatClock(s.elapsedSec)} · ${etaText(s)}`);
    const notes: string[] = [];
    if (s.resumed) notes.push('이전에 끝난 구간은 건너뛰고 이어서 처리하고 있습니다.');
    if (s.grew) notes.push('일부 구간을 더 잘게 나눠 처리하느라 구간 수가 늘었습니다. 남은 시간 예상이 늘어날 수 있습니다.');
    setText(r.note, notes.join(' '));
    r.note.toggleClass('r2p-hidden', notes.length === 0);
    const showBanner = s.hiddenSecLast > 0 && !s.waitingBackground;
    setText(r.banner, showBanner ? hiddenBanner(s.hiddenSecLast) : '');
    r.banner.toggleClass('r2p-hidden', !showBanner);
    const o = s.outage;
    r.outageBox.toggleClass('r2p-hidden', o === null);
    if (o) {
      setText(r.outageLine, outageText(o));
      setText(r.outageSub, `끝난 구간은 다시 하지 않습니다. ${countdownText(o.giveUpInSec)} 안에 서버가 돌아오지 않으면 자동 재시도를 멈추고, 나중에 “이어서 처리”로 계속할 수 있습니다.`);
    }
    setText(r.cancel, o ? '취소' : '중단');
    r.cancel.disabled = s.phase === 'cancelling';
    r.skip.toggleClass('r2p-hidden', !(s.stage === 'speakers' && s.phase === 'running'));
  }

  // ---------------------------------------------------------------- finished

  private buildFinished(s: RunSnapshot): void {
    const o = s.outcome;
    if (!o) return;
    const { runner, actions } = this.host;
    const card = this.el.createDiv({ cls: ['r2p-runcard', 'is-finished', `is-${o.type}`], attr: { role: 'status' } });
    card.createDiv({ cls: 'r2p-run-headline', text: outcomeHeadline(o) });
    card.createDiv({ cls: 'r2p-run-title', text: s.title });
    const body = card.createDiv({ cls: 'r2p-run-body' });
    const bar = card.createDiv({ cls: 'r2p-run-actions' });
    const dismiss = (): void => runner.dismiss();
    const view = (path: string): void => this.handlers.openMeeting(path, 'summary');

    switch (o.type) {
      case 'done':
        this.doneBody(body, bar, o, s);
        break;
      case 'duplicate':
        body.createDiv({ text: '같은 녹음으로 만든 회의 노트가 이미 있습니다. 기존 노트를 새 결과로 고치거나, 별도 노트로 하나 더 만들 수 있습니다.' });
        textButton(bar, '회의 보기', () => view(o.notePath), { cta: true });
        textButton(bar, '기존 노트 고치기', () => runner.rerun({ allowDuplicate: true, duplicateMode: 'update' }));
        textButton(bar, '새 노트로 만들기', () => runner.rerun({ allowDuplicate: true, duplicateMode: 'copy' }));
        textButton(bar, '닫기', dismiss);
        break;
      case 'locked':
        body.createDiv({ text: '검토 완료로 표시된 노트의 요약은 자동으로 바꾸지 않습니다.' });
        textButton(bar, '회의 보기', () => view(o.notePath), { cta: true });
        textButton(bar, '그래도 바꾸기', () => {
          void confirmModal(this.host.app, {
            title: '검토 완료 노트 바꾸기',
            body: '검토 완료로 표시된 회의 노트의 요약을 새 결과로 바꿉니다. 이전 내용은 노트 기록에 남습니다. 계속할까요?',
            ok: '바꾸기',
            cancel: '취소',
            danger: true,
          }).then((ok) => {
            if (ok) runner.rerun({ allowDuplicate: true, duplicateMode: 'update', overwriteReviewed: true });
          });
        });
        textButton(bar, '닫기', dismiss);
        break;
      case 'partial':
        if (s.outageGaveUpMin !== null) body.createDiv({ cls: 'r2p-banner r2p-banner-warn', text: outageGaveUpText(s.outageGaveUpMin) });
        renderError(body, o.failed[0]?.error ? { message: '일부 구간을 전사하지 못했습니다.', next: partialNext(o.failed[0].error), action: 'retry', detail: o.failed[0].error } : new Error('전사 실패'), {
          retry: () => runner.rerun(),
        });
        textButton(bar, '다시 시도', () => runner.rerun(), { cta: true });
        textButton(bar, '빈 구간으로 표시하고 저장', () => runner.rerun({ allowGaps: true }));
        textButton(bar, '닫기', dismiss);
        break;
      case 'cancelled':
        body.createDiv({ text: '이어서 처리하면 끝난 전사·요약은 다시 하지 않습니다.' });
        textButton(bar, '이어서 처리', () => runner.rerun(), { cta: true });
        textButton(bar, '닫기', dismiss);
        break;
      case 'aborted':
        textButton(bar, '닫기', dismiss, { cta: true });
        break;
      case 'error': {
        if (s.outageGaveUpMin !== null) body.createDiv({ cls: 'r2p-banner r2p-banner-warn', text: outageGaveUpText(s.outageGaveUpMin) });
        const minutesFailed = s.minutes && (o.error instanceof LlmCallError || o.error instanceof LlmOutputError);
        if (minutesFailed) body.createDiv({ text: '회의록을 정리하지 못했습니다. 아무것도 저장하지 않았습니다.' });
        renderError(body, o.error, { retry: () => runner.rerun(), 'open-settings': () => actions.openSettings(), 'pick-file': dismiss });
        textButton(bar, '다시 시도', () => runner.rerun(), { cta: true });
        if (minutesFailed) textButton(bar, '원문 그대로 저장', () => runner.rerun({ minutesVerbatim: true }));
        textButton(bar, '닫기', dismiss);
        break;
      }
    }
  }

  private doneBody(body: HTMLElement, bar: HTMLElement, o: Extract<RunOutcome, { type: 'done' }>, s: RunSnapshot): void {
    const { host } = this;
    const f = o.final;
    const lines = body.createDiv({ cls: 'r2p-run-lines' });
    const unsorted = f.project.project === UNSORTED_PROJECT;
    lines.createDiv({ text: `제목: ${o.title}${o.titleAuto ? ' (자동)' : ''}` });
    if (o.termFixCount > 0) lines.createDiv({ cls: 'r2p-run-sub', text: `용어집으로 ${o.termFixCount}곳을 고쳤습니다.` });
    const proj = lines.createDiv();
    proj.createSpan({ text: projectOutcomeText(f.project) });
    if (f.project.method === 'llm' && f.project.reason) proj.createSpan({ cls: 'r2p-run-sub', text: ` · 자동 분류: ${f.project.reason}` });
    const kindLine = kindOutcomeText(f.kind);
    if (kindLine !== null) lines.createDiv({ cls: 'r2p-run-kind', text: kindLine });
    const pending = f.speakersPending ?? [];
    if (pending.length > 0) lines.createDiv({ cls: 'r2p-hint', text: speakersPendingText(pending.length, host.settings.autoResummarizeAfterSpeakers !== false) });
    if (o.segmentCount !== null) lines.createDiv({ text: `구간 ${o.segmentCount}개${o.resumed ? ' · 이어서 처리함' : ''} · 걸린 시간 ${formatDuration(s.elapsedSec)}` });

    if (f.summaryError) {
      const box = body.createDiv();
      renderError(box, f.summaryError, { 'open-settings': () => host.actions.openSettings() });
      box.createDiv({ cls: 'r2p-hint', text: '요약은 만들지 못했지만 전사는 저장했습니다. 회의 화면에서 다시 처리할 수 있습니다.' });
    }
    if (o.gaps.length > 0) {
      const w = body.createDiv({ cls: 'r2p-banner r2p-banner-warn r2p-run-gaps' });
      w.createDiv({ cls: 'r2p-run-gaps-title', text: '전사 확인이 필요한 구간' });
      const ul = w.createEl('ul');
      for (const g of o.gaps) ul.createEl('li', { text: g.text });
    }
    const other = [...f.warnings, ...o.parseWarnings];
    if (other.length > 0) {
      const d = body.createEl('details', { cls: 'r2p-details', attr: other.length <= 3 ? { open: '' } : {} });
      d.createEl('summary', { text: `확인할 점 ${other.length}건` });
      const ul = d.createEl('ul');
      for (const w of other) ul.createEl('li', { text: w });
    }
    const groups = groupWrittenPaths(f.written, host.settings.rootFolder);
    if (groups.length > 0) {
      const d = body.createEl('details', { cls: 'r2p-details r2p-written' });
      d.createEl('summary', { text: `만든 파일 ${f.written.length}개` });
      for (const g of groups) {
        const gd = d.createDiv({ cls: 'r2p-written-group' });
        gd.createDiv({ cls: 'r2p-run-sub', text: g.label });
        for (const p of g.paths) {
          const a = gd.createEl('a', { cls: 'r2p-link', text: p.replace(/^.*\//, '').replace(/\.md$/, '') });
          a.addEventListener('click', () => host.actions.openNoteFile(p));
        }
      }
    }

    textButton(bar, '회의 열기', () => this.handlers.openMeeting(o.notePath, 'summary'), { cta: true, icon: 'file-text' });
    if (pending.length > 0) textButton(bar, '화자 이름 지정', () => host.actions.nameSpeakers(o.notePath), { icon: 'users' });
    textButton(bar, 'GPT에 보내기', () => this.handlers.openMeeting(o.notePath, 'gpt'), { icon: 'send' });
    textButton(bar, '제목 바꾸기', () => void promptRenameMeeting(host, o.notePath, o.title), { icon: 'pencil' });
    textButton(
      bar,
      unsorted ? '프로젝트 지정' : '프로젝트 바꾸기',
      () =>
        openAssignProject(host, {
          meetingPath: o.notePath,
          meetingTitle: o.title,
          suggestion: f.project.suggestedProject ?? null,
          current: unsorted ? null : f.project.project,
        }),
      { icon: 'folder-input' },
    );
    addGitSyncButton(bar, host);
    textButton(bar, '닫기', () => host.runner.dismiss());
  }

  dispose(): void {
    this.disposed = true;
    this.unsub?.();
    this.unsub = null;
    this.el.empty();
  }
}

/** Compact one-line version for the meeting and project screens: status, ETA, thin bar. Tap goes home (the full card). */
export class RunBar {
  private unsub: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly el: HTMLElement,
    private readonly host: ViewHost,
    private readonly handlers: RunPanelHandlers,
  ) {
    this.el.addClass('r2p-runbar-host');
    this.unsub = host.runner.subscribe((s) => this.render(s));
  }

  private render(s: RunSnapshot | null): void {
    if (this.disposed) return;
    const el = this.el;
    if (!s) {
      el.empty();
      return;
    }
    if (s.phase === 'finished') {
      el.empty();
      const o = s.outcome;
      const row = el.createDiv({ cls: 'r2p-runstrip is-finished' });
      row.createSpan({ cls: 'r2p-runstrip-text', text: outcomeHeadline(o) });
      const done = o?.type === 'done';
      textButton(row, done ? '회의 열기' : '자세히', () => (o && o.type === 'done' ? this.handlers.openMeeting(o.notePath, 'summary') : this.handlers.openHome()), { cta: done, cls: 'r2p-runstrip-btn' });
      textButton(row, '닫기', () => this.host.runner.dismiss(), { cls: 'r2p-runstrip-btn' });
      return;
    }
    let row = el.querySelector<HTMLElement>('.r2p-runstrip.is-running');
    if (!row) {
      el.empty();
      row = el.createDiv({ cls: 'r2p-runstrip is-running', attr: { role: 'button', tabindex: '0', 'aria-label': '처리 진행 상황 보기' } });
      row.createSpan({ cls: 'r2p-runstrip-text' });
      const bar = row.createEl('progress', { cls: 'r2p-bar r2p-runstrip-bar' });
      bar.max = 1;
      row.addEventListener('click', () => this.handlers.openHome());
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.handlers.openHome();
        }
      });
    }
    setText(row.querySelector<HTMLElement>('.r2p-runstrip-text'), `처리 중 · ${statusText(s)} · ${etaText(s)}`);
    const bar = row.querySelector<HTMLProgressElement>('progress');
    if (bar) bar.value = s.fraction;
  }

  dispose(): void {
    this.disposed = true;
    this.unsub?.();
    this.unsub = null;
    this.el.empty();
  }
}
