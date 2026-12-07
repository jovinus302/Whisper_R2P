import { FuzzySuggestModal, Notice } from 'obsidian';
import { createPreReview, listProjectNames, myProjectsOf } from '../../app/review';
import { sameProject } from '../../review/model';
import { friendlyError } from '../logic/errors';
import { noticeError, noticeWithAction } from '../util';
import type { ViewHost } from './types';

/** Pre-reviews in flight and the last failure, per project. They outlive the radar screen and the command. */
const running = new Set<string>();
const lastError = new Map<string, string>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const l of listeners) l();
}

export function preReviewRunning(project: string): boolean {
  return running.has(project);
}

export function preReviewError(project: string): string | null {
  return lastError.get(project) ?? null;
}

/** Returns the unsubscribe function. */
export function onPreReviewChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Makes one pre-review (one model call); the result is offered in a notice. Repeated clicks while running are ignored. */
export async function startPreReview(host: ViewHost, project: string): Promise<void> {
  if (running.has(project)) {
    new Notice(`‘${project}’ 사전 리뷰를 이미 만들고 있습니다.`);
    return;
  }
  running.add(project);
  lastError.delete(project);
  changed();
  new Notice(`‘${project}’ 사전 리뷰를 만드는 중입니다 (보통 1~2분).`);
  try {
    const r = await createPreReview(host.buildDeps(), project);
    const extra = r.warnings.length > 0 ? ` (${r.warnings[0]})` : '';
    noticeWithAction(`‘${project}’ 사전 리뷰를 만들었습니다.${extra}`, '열기', () => host.actions.openNoteFile(r.path), 10000);
  } catch (e) {
    lastError.set(project, friendlyError(e).message);
    noticeError(`‘${project}’ 사전 리뷰를 만들지 못했습니다`, e);
  } finally {
    running.delete(project);
    changed();
  }
}

class ProjectPickModal extends FuzzySuggestModal<string> {
  constructor(
    private readonly host: ViewHost,
    private readonly projects: string[],
  ) {
    super(host.app);
    this.setPlaceholder('사전 리뷰를 만들 프로젝트');
  }

  getItems(): string[] {
    return this.projects;
  }

  getItemText(item: string): string {
    return item;
  }

  onChooseItem(item: string): void {
    void startPreReview(this.host, item);
  }
}

/** Command "사전 리뷰 만들기": my projects first, then the others. */
export async function pickPreReviewProject(host: ViewHost): Promise<void> {
  try {
    const deps = host.buildDeps();
    const projects = await listProjectNames(deps);
    const mine = (await myProjectsOf(deps)).filter((p) => projects.some((x) => sameProject(x, p)));
    const all = [...mine, ...projects.filter((p) => !mine.some((x) => sameProject(x, p)))];
    if (all.length === 0) {
      new Notice('아직 프로젝트가 없습니다. 회의를 처리하면 프로젝트가 생깁니다.');
      return;
    }
    new ProjectPickModal(host, all).open();
  } catch (e) {
    noticeError('프로젝트 목록을 읽지 못했습니다', e);
  }
}
