import { Menu, Modal, Notice, type App } from 'obsidian';
import type { SplitPartSpec } from '../../app';
import { promptText } from '../ConfirmModal';
import { menuGroups, newSpeakerLabel, type RankedPeople } from '../logic/personRank';
import { buildDraft, toggleCut } from '../logic/splitBlock';
import { splitPieces } from '../../transcript/splitBlock';
import { normalizeSpeakerName } from '../../vault';
import { formatClock } from '../logic/transcriptRows';

export interface SplitModalInput {
  text: string;
  startSec: number;
  endSec: number | null;
  /** Speaker of the block (stays on the first part). */
  label: string;
  /** Other speakers of the meeting (labels included), offered first. */
  others: string[];
  ranked: RankedPeople;
  /** Speaker labels in the transcript (for a fresh "화자 N"). */
  labels: string[];
  /** The neighbouring speaker that differs from `label`, if any (default of the second part). */
  neighbour: string | null;
  /** Cuts (piece indices) selected when the dialog opens, and the speaker to start them with, by cut index. */
  initialCuts?: number[];
  initialSpeakers?: Record<number, string>;
  /** A muted line under the instructions. */
  hint?: string;
  /** Called with the cuts the user confirmed (for the local edit log). */
  onConfirm?: (cuts: number[]) => void;
}

class SplitBlockModal extends Modal {
  private settled = false;
  private cuts: number[] = [];
  private readonly chosen = new Map<number, string>();
  private readonly pieceCount: number;
  private readonly fresh: string;

  constructor(
    app: App,
    private readonly o: SplitModalInput,
    private readonly done: (v: SplitPartSpec[] | null) => void,
  ) {
    super(app);
    this.pieceCount = splitPieces(o.text).length;
    this.cuts = [...new Set(o.initialCuts ?? [])].filter((c) => c >= 1 && c < this.pieceCount).sort((a, b) => a - b);
    for (const [k, v] of Object.entries(o.initialSpeakers ?? {})) this.chosen.set(Number(k), v);
    this.fresh = newSpeakerLabel(o.labels);
  }

  private draft() {
    return buildDraft({
      text: this.o.text,
      startSec: this.o.startSec,
      endSec: this.o.endSec,
      label: this.o.label,
      other: this.o.neighbour ?? this.fresh,
      cuts: this.cuts,
      chosen: this.chosen,
    });
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText(`‘${this.o.label}’ 발언 나누기`);
    this.render();
  }

  private pick(evt: MouseEvent, cut: number, current: string): void {
    const m = new Menu();
    const set = (n: string): void => {
      this.chosen.set(cut, n);
      this.render();
    };
    m.addItem((i) => i.setTitle(`${this.o.label} (원래 화자)`).setIcon('user-check').onClick(() => set(this.o.label)));
    const first = this.o.others.filter((x) => x !== this.o.label);
    for (const g of menuGroups(this.o.ranked, { first, max: 10 })) {
      m.addSeparator();
      m.addItem((i) => i.setTitle(g.title).setDisabled(true));
      for (const name of g.names) m.addItem((i) => i.setTitle(name).setIcon('user').setChecked(name === current).onClick(() => set(name)));
    }
    m.addSeparator();
    m.addItem((i) => i.setTitle(`${this.fresh} (새 화자)`).setIcon('user-plus').onClick(() => set(this.fresh)));
    m.addItem((i) =>
      i.setTitle('직접 입력…').setIcon('pencil').onClick(() => {
        void promptText(this.app, {
          title: '화자 이름',
          placeholder: '예: 김하늘',
          ok: '확인',
          suggestions: [...first, ...this.o.ranked.inMeeting, ...this.o.ranked.frequent, ...this.o.ranked.rest].slice(0, 300),
        }).then((v) => {
          const n = v === null ? '' : normalizeSpeakerName(v);
          if (n !== '') set(n);
        });
      }),
    );
    m.showAtMouseEvent(evt);
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    const d = this.draft();
    contentEl.createDiv({
      cls: 'r2p-hint',
      text: '다른 사람이 말하기 시작하는 문장을 눌러 주세요. 여러 번 눌러 더 나눌 수 있고, 다시 누르면 취소됩니다.',
    });
    if (this.o.hint) contentEl.createDiv({ cls: 'r2p-hint', text: this.o.hint });
    const list = contentEl.createDiv({ cls: 'r2p-split-list' });
    const partHead = (j: number, cut: number | null): void => {
      const row = list.createDiv({ cls: 'r2p-split-part' });
      row.createSpan({ cls: 'r2p-split-part-title', text: `부분 ${j + 1}` });
      if (d.parts[j].startLabel !== '') row.createSpan({ cls: 'r2p-hint', text: j === 0 ? formatClock(this.o.startSec) : `≈ ${d.parts[j].startLabel}` });
      if (cut === null) {
        row.createSpan({ text: `${this.o.label} (그대로)` });
      } else {
        const b = row.createEl('button', { text: `${d.parts[j].speaker} ▾`, cls: 'r2p-split-speaker' });
        b.addEventListener('click', (e) => this.pick(e, cut, d.parts[j].speaker));
      }
    };
    let part = 0;
    d.pieces.forEach((p, i) => {
      if (i === 0) partHead(0, null);
      else if (d.cuts.includes(i)) {
        part++;
        partHead(part, i);
      }
      const el = list.createEl('button', { cls: `r2p-split-piece${d.cuts.includes(i) ? ' is-cut' : ''}`, text: p.text });
      if (i === 0) el.disabled = true;
      el.addEventListener('click', () => {
        this.cuts = toggleCut(this.cuts, i, d.pieces.length);
        this.render();
      });
    });
    const bar = contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    bar.createEl('button', { text: '취소' }).addEventListener('click', () => this.finish(null));
    const ok = bar.createEl('button', { text: d.cuts.length > 0 ? `${d.parts.length}개로 나누기` : '나누기', cls: 'mod-cta' });
    ok.disabled = d.cuts.length === 0;
    ok.addEventListener('click', () => {
      if (d.starts.some((s) => s === null)) {
        new Notice('구간이 너무 짧아 이만큼 나눌 수 없습니다. 나누는 곳을 줄여 주세요.');
        return;
      }
      this.o.onConfirm?.(d.cuts);
      this.finish(d.parts.map((p) => ({ speaker: p.speaker, lines: p.lines })));
    });
  }

  private finish(v: SplitPartSpec[] | null): void {
    if (this.settled) return;
    this.settled = true;
    this.done(v);
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.done(null);
    }
    this.contentEl.empty();
  }
}

/** Opens the split dialog; resolves with the parts (speaker + text lines) or null when cancelled. */
export function chooseSplit(app: App, o: SplitModalInput): Promise<SplitPartSpec[] | null> {
  return new Promise((resolve) => new SplitBlockModal(app, o, resolve).open());
}
