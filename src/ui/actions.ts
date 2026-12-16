import { Notice } from 'obsidian';
import { copyForGpt, ensureScaffold, manualRenameDrafts, type AppDeps } from '../app';
import { listPeople, normalizeRoot, type ClipboardKind } from '../vault';
import { rankPeople, flattenRanked, usageFromRows } from './logic/personRank';
import { CopyChooserModal } from './HubModal';
import type { UnfinishedJob } from './logic/jobs';
import { meetingPathFor } from './logic/meetingPath';
import type { Route } from './logic/route';
import { ImportMinutesModal, PasteTranscriptModal, ProcessRecordingModal, type RecordingModalOptions } from './ProcessModals';
import { HOME } from './logic/route';
import type { ViewHost } from './view/types';
import { REDO_BUSY_SPEAKERS } from './SummaryRedoScheduler';
import { AskModal, CopyPartModal, PasteAnswerModal, SpeakersModal } from './ShareModals';
import { noticeError, noticeWithAction, openNote, writeClipboard } from './util';

export type ActionsHost = ViewHost;

const COPY_DONE: Record<ClipboardKind['kind'], string> = {
  summary: '정리본을 복사했습니다',
  transcript: '전사 전문을 복사했습니다',
  'summary+context': '정리본과 프로젝트 맥락을 복사했습니다',
  'transcript-range': '전사 일부를 복사했습니다',
  'transcript-speakers': '전사 일부를 복사했습니다',
};

/** The one place that opens every flow (commands, hub, menus and the header button). */
export class R2PActions {
  /** Set by main.ts; opens the hub modal. */
  openHubImpl: (() => void) | null = null;
  /** Set by main.ts; opens (or reveals) the R2P meetings view. */
  openViewImpl: ((route?: Route) => void) | null = null;

  constructor(private readonly host: ActionsHost) {}

  private readonly getDeps = (): AppDeps => this.host.buildDeps();
  private readonly onOpenSettings = (): void => this.openSettings();

  openHub(): void {
    this.openHubImpl?.();
  }

  openView(route?: Route): void {
    this.openViewImpl?.(route);
  }

  openSettings(): void {
    try {
      // Private Obsidian API: no typings.
      const s = (this.host.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => void } }).setting;
      s?.open?.();
      s?.openTabById?.(this.host.manifest.id);
    } catch {
      new Notice('설정 > 커뮤니티 플러그인 > R2P Meeting Notes에서 설정할 수 있습니다.');
    }
  }

  /** One run at a time: a second request gets a clear message and a way to see the running one. */
  private busy(): boolean {
    if (!this.host.runner.isBusy()) return false;
    noticeWithAction('이미 처리 중인 작업이 있습니다. 끝난 뒤에 새로 시작할 수 있습니다.', '진행 보기', () => this.openView(HOME), 8000);
    return true;
  }

  processRecording(opts: RecordingModalOptions = {}): void {
    if (this.busy() || !this.ensureKeys('transcribe', 'llm')) return;
    new ProcessRecordingModal(this.host, this.getDeps, opts).open();
  }

  pasteTranscript(): void {
    if (this.busy() || !this.ensureKeys('llm')) return;
    new PasteTranscriptModal(this.host, this.getDeps).open();
  }

  importMinutes(): void {
    if (this.busy() || !this.ensureKeys('llm')) return;
    new ImportMinutesModal(this.host, this.getDeps).open();
  }

  /** Unfinished recording job: the user picks the same file again and finished segments are skipped. */
  resumeJob(job: UnfinishedJob): void {
    this.processRecording({ resume: job });
  }

  /** Opens the note in a new tab (never replaces the R2P view). */
  openNoteFile(path: string): void {
    void openNote(this.host.app, path, { newTab: true });
  }

  async copy(kind: ClipboardKind, meetingPath: string): Promise<void> {
    try {
      const text = await copyForGpt(this.getDeps(), meetingPath, kind);
      const ok = await writeClipboard(text);
      new Notice(ok ? `${COPY_DONE[kind.kind]} (${text.length.toLocaleString()}자)` : '클립보드에 복사하지 못했습니다.');
    } catch (e) {
      noticeError('복사 실패', e);
    }
  }

  copyPart(meetingPath: string): void {
    new CopyPartModal(this.host.app, this.getDeps, meetingPath).open();
  }

  /** Phase 1: a small chooser of what to copy. */
  gptSend(meetingPath: string): void {
    new CopyChooserModal(this.host.app, this, meetingPath).open();
  }

  gptPaste(meetingPath: string): void {
    if (!this.ensureKeys('llm')) return;
    new PasteAnswerModal(this.host.app, this.getDeps, meetingPath, this.onOpenSettings).open();
  }

  ask(meetingPath: string): void {
    if (!this.ensureKeys('llm')) return;
    new AskModal(this.host.app, this.getDeps, meetingPath, this.onOpenSettings).open();
  }

  nameSpeakers(meetingPath: string): void {
    if (this.host.redo.running(meetingPath)) {
      new Notice(REDO_BUSY_SPEAKERS, 6000);
      return;
    }
    new SpeakersModal(this.host.app, this.getDeps, meetingPath, this.onOpenSettings, (p) => void this.host.redo.notify(p, 'batch'), () => this.rankedNames(meetingPath), (before, renamed) => {
      try {
        this.host.qaLog.append(manualRenameDrafts({ meeting: meetingPath, transcript: before, renamed }));
      } catch {
        /* the log never gets in the way */
      }
    }).open();
  }

  /** People in the order the pickers offer them for this meeting (this meeting, frequent, rest). */
  private async rankedNames(meetingPath: string): Promise<string[]> {
    const row = this.host.index.rows().find((r) => r.path === meetingPath);
    let people: string[] = [];
    try {
      people = await listPeople(this.host.buildDeps().vault, normalizeRoot(this.host.settings.rootFolder));
    } catch {
      people = [];
    }
    const usage = usageFromRows(this.host.index.rows(), { now: new Date(), project: row?.project ?? null, excludePath: meetingPath });
    return flattenRanked(rankPeople({ inMeeting: row?.attendees ?? [], people, usage })).slice(0, 300);
  }

  async setup(): Promise<void> {
    const r = await ensureScaffold(this.getDeps(), true);
    if (r.error) new Notice(`초기 설정 실패: ${r.error}`);
    else new Notice(`초기 설정 완료: 새로 만든 파일 ${r.written.length}개, 이미 있어 건너뜀 ${r.skipped.length}개`);
  }

  /** Path for commands: the active meeting, or a Notice with a "R2P 메뉴 열기" button and null. */
  requireMeeting(): string | null {
    const p = meetingPathFor(this.host.app.workspace.getActiveFile()?.path ?? '', this.host.settings.rootFolder);
    if (!p) noticeWithAction('회의 노트(또는 전사 노트)를 연 상태에서 실행해 주세요.', 'R2P 메뉴 열기', () => this.openHub());
    return p;
  }

  /** True when the keys are present; otherwise a Notice with a "설정 열기" button and false. */
  ensureKeys(...which: ('transcribe' | 'llm')[]): boolean {
    const s = this.host.settings;
    for (const w of which) {
      const cfg = w === 'transcribe' ? s.transcribe : s.llm;
      if (cfg.apiKey.trim() === '' || cfg.baseUrl.trim() === '') {
        noticeWithAction(`${w === 'transcribe' ? '전사' : 'LLM'} 서버 주소와 API 키가 아직 없습니다.`, '설정 열기', () => this.openSettings());
        return false;
      }
    }
    return true;
  }
}
