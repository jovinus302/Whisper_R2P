import { Modal, Notice } from 'obsidian';
import { LIMITS } from '../../assistant/snapshot';
import { undoRecordedSerial } from '../../app/undo';
import { GLOBAL_KEY, meetingKey, type AssistantEvent, type AssistantKey } from '../logic/assistantStore';
import { describeAssistantAction, doneSummary, outcomeLine } from '../logic/assistantView';
import { UNDO_BUSY_NOTICE, offerUndo, renderError } from '../util';
import { renderChangeCard } from './changeCards';
import { openBackfill } from './BackfillModal';
import type { ViewHost } from './types';

export interface AssistantOpen {
  meetingPath: string | null;
  /** Called after a run changed something; `newPath` is the meeting's path afterwards (a move changes it). */
  onChanged?: (newPath: string | null) => void;
}

const MEETING_EXAMPLES = [
  '요약을 3줄로 줄여줘',
  '두 번째 결정 빼줘',
  '할 일 담당자를 김철수로 바꿔줘',
  '화자2는 박영희야',
  '‘알투피’는 항상 ‘R2P’로 써줘',
  '이 회의를 ○○ 프로젝트로 옮겨줘',
];
const GLOBAL_EXAMPLES = ['‘알투피’는 ‘R2P’로 기억해줘', '용어집에서 ○○ 빼줘'];
const SLOW_HINT = '서버 응답을 기다리는 중입니다. 서버가 잠시 멈추면 설정의 재시도 시간까지 자동으로 다시 시도합니다.';

class AssistantModal extends Modal {
  private key: AssistantKey;
  private meetingPath: string | null;
  private unsub: (() => void) | null = null;
  private timer: number | null = null;
  private undone = false;
  private offered = false;
  private notified = false;

  constructor(
    private readonly host: ViewHost,
    private readonly o: AssistantOpen,
  ) {
    super(host.app);
    this.meetingPath = o.meetingPath;
    this.key = o.meetingPath ? meetingKey(o.meetingPath) : GLOBAL_KEY;
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.modalEl.addClass('r2p-assistant');
    this.titleEl.setText(this.meetingPath ? '말로 고치기' : '말로 시키기');
    this.unsub = this.host.assistant.subscribe(this.key, (e) => this.onEvent(e));
    this.paint();
  }

  onClose(): void {
    this.unsub?.();
    this.stopTimer();
    const slot = this.host.assistant.get(this.key);
    if (slot.phase === 'done' && slot.result.undo && !this.undone && !this.offered) {
      this.offered = true;
      offerUndo(this.host, slot.result.undo, doneSummary(slot.result));
    }
    this.contentEl.empty();
  }

  private onEvent(e: AssistantEvent): void {
    if (e === 'error') {
      const msg = this.host.assistant.lastError.get(this.key) ?? '';
      new Notice(msg.includes('다시 요청') ? msg : `적용하지 못했습니다: ${msg}`, 8000);
      return;
    }
    // a project move changes the path: the store has moved the slot, so follow it
    this.follow();
    const slot = this.host.assistant.get(this.key);
    if (slot.phase === 'done' && !this.notified) {
      this.notified = true;
      const renamed = slot.proposal.result.actions.some((va) => va.action.type === 'speaker_rename' && slot.result.outcomes.some((o) => o.id === va.action.id && o.status === 'applied'));
      if (renamed && slot.result.meetingPath) void this.host.redo.notify(slot.result.meetingPath, 'batch');
      this.o.onChanged?.(slot.result.meetingPath);
    }
    this.paint();
  }

  private follow(): void {
    const k = this.host.assistant.resolve(this.key);
    if (k !== this.key) {
      this.key = k;
      this.meetingPath = k === GLOBAL_KEY ? null : k.slice(2);
    }
  }

  private stopTimer(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  /** Guards of the meeting scope; true = go on. */
  private guard(): boolean {
    const path = this.meetingPath;
    if (!path) {
      // the global scope writes the glossary: not while a run writes notes
      if (this.host.runner.writesVault()) {
        new Notice('회의를 처리하는 중이라 지금은 고칠 수 없습니다.', 6000);
        return false;
      }
      return true;
    }
    if (this.host.runner.writesVault() || this.host.runner.targets(path)) {
      new Notice('이 회의를 처리하는 중이라 지금은 고칠 수 없습니다.', 6000);
      return false;
    }
    if (this.host.flows.busy(path)) {
      new Notice('GPT 탭의 요청이 끝난 뒤 다시 시도해 주세요.', 6000);
      return false;
    }
    return true;
  }

  private paint(): void {
    this.follow();
    const store = this.host.assistant;
    const slot = store.get(this.key);
    const c = this.contentEl;
    c.empty();
    this.stopTimer();
    const sub = this.meetingPath ? (this.host.index.rows().find((r) => r.path === this.meetingPath)?.title ?? '') : '용어집을 말로 고칠 수 있습니다.';
    if (sub) c.createDiv({ cls: 'r2p-hint r2p-assistant-sub', text: sub });

    if (slot.phase === 'idle') return this.paintIdle(c, slot.draft, slot.error);
    if (slot.phase === 'running') return this.paintRunning(c, slot.startedAt);
    this.paintProposal(c, slot);
  }

  private paintIdle(c: HTMLElement, draft: string, error: string | null): void {
    const store = this.host.assistant;
    const chips = c.createDiv({ cls: 'r2p-assistant-chips' });
    const area = c.createEl('textarea', {
      cls: 'r2p-assistant-input',
      attr: { rows: '4', placeholder: '무엇을 바꿀까요? 예: 결정사항에서 두 번째 줄을 빼줘' },
    });
    area.value = draft;
    const count = c.createDiv({ cls: 'r2p-hint r2p-assistant-count' });
    const send = c.createEl('button', { text: '보내기', cls: 'mod-cta', attr: { type: 'button' } });
    const sync = (): void => {
      const n = area.value.length;
      count.setText(`${n}/${LIMITS.instruction}`);
      count.toggleClass('is-over', n > LIMITS.instruction);
      send.disabled = area.value.trim() === '' || n > LIMITS.instruction;
    };
    area.addEventListener('input', () => {
      store.setDraft(this.key, area.value);
      sync();
    });
    for (const ex of this.meetingPath ? MEETING_EXAMPLES : GLOBAL_EXAMPLES) {
      chips.createEl('button', { text: ex, cls: 'r2p-chip', attr: { type: 'button' } }).addEventListener('click', () => {
        area.value = ex;
        store.setDraft(this.key, ex);
        sync();
        area.focus();
      });
    }
    sync();
    // no Enter-to-send: Korean IME composition uses Enter
    send.addEventListener('click', () => {
      if (!this.guard()) return;
      store.send(this.key);
    });
    const turns = store.history(this.key).length;
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    if (turns > 0) {
      bar.createSpan({ cls: 'r2p-hint', text: `앞의 대화 ${turns}개를 기억하고 있습니다.` });
      bar.createEl('button', { text: '새로 시작', cls: 'r2p-linkbtn', attr: { type: 'button' } }).addEventListener('click', () => store.reset(this.key));
    }
    bar.appendChild(send);
    bar.createEl('button', { text: '닫기', attr: { type: 'button' } }).addEventListener('click', () => this.close());
    if (error) renderError(c.createDiv(), error);
  }

  private paintRunning(c: HTMLElement, startedAt: number): void {
    const row = c.createDiv({ cls: 'r2p-assistant-running', attr: { 'aria-live': 'polite' } });
    row.createSpan({ cls: 'r2p-spinner' });
    const label = row.createSpan();
    const hint = c.createDiv({ cls: 'r2p-hint' });
    const tick = (): void => {
      const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      label.setText(`요청을 보내는 중… ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`);
      if (s >= 20) hint.setText(SLOW_HINT);
    };
    tick();
    this.timer = window.setInterval(tick, 1000);
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '취소', attr: { type: 'button' } }).addEventListener('click', () => this.host.assistant.cancel(this.key));
  }

  private paintProposal(c: HTMLElement, slot: Extract<ReturnType<ViewHost['assistant']['get']>, { proposal: unknown }>): void {
    const store = this.host.assistant;
    const p = slot.proposal;
    const phase = slot.phase;
    c.createDiv({ cls: 'r2p-assistant-reply', text: p.result.reply });
    const list = c.createDiv({ cls: 'r2p-assistant-cards' });
    const outcomes = phase === 'done' ? new Map(slot.result.outcomes.map((o) => [o.id, o])) : new Map<string, never>();
    for (const va of p.result.actions) {
      const a = va.action;
      const v = describeAssistantAction(a, p.snapshot);
      const out = outcomes.get(a.id);
      const unsupported = a.type === 'unsupported';
      renderChangeCard(
        list,
        v,
        {
          checked: slot.checked.has(a.id) && !unsupported,
          done: phase !== 'ready',
          applied: out?.status === 'applied',
          skipped: out && out.status !== 'applied' ? outcomeLine(out, v) : null,
        },
        { lineDiff: a.type === 'summary_set', rationale: a.why || null, evidence: [], warnings: va.warnings },
        (on) => store.toggle(this.key, a.id, on),
      );
    }
    if (p.result.dropped.length > 0) {
      const d = c.createEl('details', { cls: 'r2p-assistant-dropped' });
      d.createEl('summary', { text: `빠진 제안 ${p.result.dropped.length}개` });
      for (const x of p.result.dropped) d.createDiv({ cls: 'r2p-hint', text: `${x.raw.type}: ${x.reason}` });
    }
    const bar = c.createDiv({ cls: 'r2p-buttons r2p-footer' });

    if (phase === 'applying') {
      c.createDiv({ cls: 'r2p-hint', text: '적용하는 중…' });
      return;
    }
    if (phase === 'done') {
      c.insertBefore(c.createDiv({ cls: 'r2p-confirm-body', text: doneSummary(slot.result) }), c.firstChild);
      for (const w of slot.result.warnings) c.createDiv({ cls: 'r2p-hint is-warn', text: w });
      const rec = slot.result.undo;
      if (rec && !rec.tooLarge && rec.files.length > 0) {
        const b = bar.createEl('button', { text: '되돌리기', attr: { type: 'button' } });
        b.disabled = this.undone;
        b.addEventListener('click', () => {
          if (this.host.runner.writesVault()) {
            new Notice(UNDO_BUSY_NOTICE, 6000);
            return;
          }
          b.disabled = true;
          void undoRecordedSerial(this.host.buildDeps().vault, rec)
            .then((r) => {
              this.undone = true;
              const bad = r.skipped.filter((s) => !s.reason.startsWith('휴지통'));
              new Notice(bad.length === 0 ? '되돌렸습니다.' : `일부만 되돌렸습니다: ${[...new Set(bad.map((s) => s.reason))].join(' · ')}`);
              this.o.onChanged?.(this.meetingPath);
            })
            .catch((e: unknown) => {
              b.disabled = false;
              new Notice(`되돌리지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
            });
        });
      }
      if (slot.result.glossaryChanged.length > 0) {
        bar.createEl('button', { text: '다른 회의에도 적용', attr: { type: 'button' } }).addEventListener('click', () => openBackfill(this.host, slot.result.glossaryChanged));
      }
      bar.createEl('button', { text: '계속 말하기', attr: { type: 'button' } }).addEventListener('click', () => {
        this.notified = false;
        this.undone = false;
        this.offered = false;
        store.backToIdle(this.key);
      });
      bar.createEl('button', { text: '닫기', cls: 'mod-cta', attr: { type: 'button' } }).addEventListener('click', () => this.close());
      return;
    }

    // ready
    const k = p.result.actions.filter((a) => slot.checked.has(a.action.id) && a.action.type !== 'unsupported').length;
    if (p.result.actions.length > 0) {
      const apply = bar.createEl('button', { text: `적용 (${k}개)`, cls: 'mod-cta', attr: { type: 'button' } });
      apply.disabled = k === 0;
      apply.addEventListener('click', () => {
        if (!this.guard()) return;
        // a new apply: its result can be undone and offered again
        this.undone = false;
        this.offered = false;
        store.apply(this.key);
      });
    }
    bar.createEl('button', { text: '다시 말하기', attr: { type: 'button' } }).addEventListener('click', () => store.backToIdle(this.key, p.instruction));
    bar.createEl('button', { text: '닫기', attr: { type: 'button' } }).addEventListener('click', () => this.close());
  }
}

export function openAssistant(host: ViewHost, o: AssistantOpen): void {
  new AssistantModal(host, o).open();
}
