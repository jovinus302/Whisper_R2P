import { Notice } from 'obsidian';
import { trashEmptyAutoProject } from '../../app/assignProject';
import { deleteMeeting, describeMeetingDeletion } from '../../app/deleteMeeting';
import { renameMeetingTitle } from '../../app/meetingEdits';
import { resummarizeMeeting } from '../../app/resummarize';
import { CanonicalLockedError } from '../../vault';
import { confirmModal, promptText } from '../ConfirmModal';
import { noticeError } from '../util';
import type { ViewHost } from './types';

/** G1: refuses (with a notice) a title change, move or delete while a run is writing notes or targets this meeting. */
export function guardWriting(host: ViewHost, path: string): boolean {
  if (host.runner.writesVault() || host.runner.targets(path)) {
    new Notice('처리 중인 작업이 노트를 쓰는 중입니다. 끝난 뒤에 다시 시도해 주세요.', 6000);
    return false;
  }
  return true;
}

/**
 * Re-summarizes a meeting from its current transcript note (see `resummarizeMeeting`). Never automatic: it costs a
 * model call and replaces the summary (the old one stays in 정리 이력). A reviewed note asks first. `onDone` runs after a
 * successful run.
 */
export async function runResummarize(host: ViewHost, path: string, onDone?: () => void, opts: { label?: string } = {}): Promise<void> {
  const label = opts.label ?? '요약 다시 만들기';
  if (!guardWriting(host, path)) return;
  if (host.flows.busy(path)) {
    new Notice('이 회의의 분석이 진행 중입니다. 끝난 뒤에 다시 시도해 주세요.', 6000);
    return;
  }
  if (host.redo.running(path)) {
    new Notice('요약을 이미 다시 만드는 중입니다.', 6000);
    return;
  }
  host.redo.markRunning(path);
  const progress = new Notice('요약을 다시 만드는 중입니다…', 0);
  try {
    let force = false;
    for (;;) {
      try {
        const r = await resummarizeMeeting(host.buildDeps(), path, { force });
        progress.hide();
        if (r.final.summaryError) new Notice('요약을 만들지 못했습니다. 기존 요약은 그대로 둡니다.', 8000);
        else new Notice('요약을 다시 만들었습니다. 이전 요약은 정리 이력에 남아 있습니다.', 6000);
        for (const w of r.warnings) new Notice(w, 8000);
        onDone?.();
        return;
      } catch (e) {
        if (!force && e instanceof CanonicalLockedError) {
          progress.hide();
          host.redo.markDone(path);
          const ok = await confirmModal(host.app, {
            title: label,
            body: '이 회의는 ‘검토 완료’로 표시돼 있습니다. 요약을 새로 만들어 바꿀까요? 이전 요약은 정리 이력에 남습니다.',
            ok: '다시 만들기',
            cancel: '취소',
          });
          if (!ok || !guardWriting(host, path)) return;
          force = true;
          host.redo.markRunning(path);
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    progress.hide();
    noticeError('요약을 다시 만들지 못했습니다', e);
  } finally {
    host.redo.markDone(path);
  }
}

/** Obsidian's 'Deleted files' setting ('permanent' | 'system' | 'local'); null when it cannot be read. */
function trashOptionOf(host: ViewHost): string | null {
  try {
    const v = (host.app.vault as unknown as { getConfig?: (k: string) => unknown }).getConfig?.('trashOption');
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** Asks for a new shown title and applies it (the file name stays). `onDone` runs after a successful change. */
export async function promptRenameMeeting(host: ViewHost, path: string, current: string, onDone?: (title: string) => void): Promise<void> {
  const v = await promptText(host.app, { title: '제목 바꾸기', placeholder: '회의 제목', initial: current, ok: '바꾸기' });
  if (v === null || v === current) return;
  if (!guardWriting(host, path)) return;
  try {
    const r = await renameMeetingTitle(host.buildDeps(), path, v);
    new Notice('제목을 바꿨습니다.', 4000);
    for (const w of r.warnings) new Notice(w, 8000);
    onDone?.(r.title);
  } catch (e) {
    noticeError('제목을 바꾸지 못했습니다', e);
  }
}

/** Confirms and deletes a meeting (to the trash). `onDone` runs after a successful delete. */
export async function promptDeleteMeeting(host: ViewHost, path: string, onDone?: () => void): Promise<void> {
  if (!guardWriting(host, path)) return;
  if (host.flows.busy(path)) {
    new Notice('이 회의의 분석이 진행 중입니다. 끝난 뒤에 다시 시도해 주세요.', 6000);
    return;
  }
  let info;
  try {
    info = await describeMeetingDeletion(host.buildDeps(), path);
  } catch (e) {
    noticeError('회의를 지우지 못했습니다', e);
    return;
  }
  const permanent = trashOptionOf(host) === 'permanent';
  const lines = [
    `‘${info.title}’ 회의를 지웁니다.`,
    '',
    permanent
      ? `· 회의 노트와 전사 노트 ${info.transcriptCount}개를 완전히 삭제합니다 (Obsidian 설정이 ‘완전히 삭제’라서 되돌릴 수 없습니다).`
      : `· 회의 노트와 전사 노트 ${info.transcriptCount}개를 휴지통으로 옮깁니다 (Obsidian 휴지통 설정을 따릅니다).`,
  ];
  if (info.project !== null) {
    lines.push(`· 프로젝트 ‘${info.project}’에서 이 회의의 할 일 ${info.actions}건, 결정 ${info.decisions}건, 회의 연결을 뺍니다.`);
    lines.push('· 이 회의를 근거로 완료 처리된 할 일은 다시 열리고, 프로젝트 상태는 가능하면 이 회의 이전으로 되돌립니다.');
  }
  lines.push('· 같은 녹음 파일을 나중에 다시 처리하면 새 회의로 만들어집니다.', '· 사람 노트는 그대로 둡니다.');
  const ok = await confirmModal(host.app, { title: '회의 삭제', body: lines.join('\n'), ok: permanent ? '삭제' : '휴지통으로 옮기기', cancel: '취소', danger: true });
  if (!ok) return;
  if (!guardWriting(host, path)) return;
  try {
    const r = await deleteMeeting(host.buildDeps(), path);
    new Notice(permanent ? '회의를 삭제했습니다.' : '회의를 휴지통으로 옮겼습니다.', 5000);
    for (const l of [...r.removal, ...r.warnings]) new Notice(l, 10000);
    onDone?.();
    for (const p of r.emptyAutoProjects) void offerTrashEmptyProject(host, p);
  } catch (e) {
    noticeError('회의를 지우지 못했습니다', e);
  }
}

/** C5: an automatically created project that lost its last meeting; asks before moving it to the trash. */
export async function offerTrashEmptyProject(host: ViewHost, project: string): Promise<void> {
  const ok = await confirmModal(host.app, {
    title: '빈 프로젝트',
    body: `‘${project}’는 자동으로 만들어진 프로젝트인데 이제 남은 회의가 없습니다. 이 프로젝트 노트도 휴지통으로 옮길까요?`,
    ok: '프로젝트 지우기',
    cancel: '프로젝트 남겨 두기',
    danger: true,
  });
  if (!ok) return;
  try {
    const r = await trashEmptyAutoProject(host.buildDeps(), project);
    new Notice(r.trashed.length > 0 ? `‘${project}’ 프로젝트를 휴지통으로 옮겼습니다.` : '프로젝트에 회의나 할 일이 남아 있어 그대로 두었습니다.', 6000);
  } catch (e) {
    noticeError('프로젝트를 지우지 못했습니다', e);
  }
}
