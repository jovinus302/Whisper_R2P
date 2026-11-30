import { Modal, Notice } from 'obsidian';
import { assignMeetingToProject } from '../../app/assignProject';
import { listProjects, type AssignProjectResult } from '../../context';
import { UNSORTED_PROJECT, normalizeRoot } from '../../vault';
import { noticeError } from '../util';
import type { ViewHost } from './types';

export interface AssignOptions {
  meetingPath: string;
  meetingTitle: string;
  /** A project name the notes layer proposed (shown first, preselected); optional. */
  suggestion?: string | null;
  onDone?: (r: AssignProjectResult) => void;
}

/** Touch-friendly picker: an existing project (44 px rows), the suggestion, or a new name. Files an Unsorted meeting via `assignMeetingToProject`. */
class AssignProjectModal extends Modal {
  private projects: string[] = [];
  private choice: { kind: 'existing' | 'new'; name: string } | null = null;
  private busy = false;
  private okBtn!: HTMLButtonElement;
  private cancelBtn!: HTMLButtonElement;
  private input!: HTMLInputElement;
  private listEl!: HTMLElement;

  constructor(
    private readonly host: ViewHost,
    private readonly o: AssignOptions,
  ) {
    super(host.app);
  }

  onOpen(): void {
    this.modalEl.addClass('r2p-modal');
    this.titleEl.setText('프로젝트 지정');
    const { contentEl } = this;
    contentEl.createDiv({ cls: 'r2p-assign-meeting', text: this.o.meetingTitle });
    contentEl.createDiv({ cls: 'r2p-hint', text: '프로젝트를 정하면 이 회의의 결정과 할 일이 프로젝트에 모입니다. 한 번 정한 뒤에는 다른 프로젝트로 옮길 수 없습니다.' });
    this.listEl = contentEl.createDiv({ cls: 'r2p-pick-list', attr: { role: 'radiogroup', 'aria-label': '프로젝트' } });
    this.listEl.createDiv({ cls: 'r2p-hint', text: '불러오는 중…' });
    contentEl.createDiv({ cls: 'r2p-pick-new-title', text: '새 프로젝트' });
    this.input = contentEl.createEl('input', { type: 'text', cls: 'r2p-prompt-input', attr: { placeholder: '새 프로젝트 이름', 'aria-label': '새 프로젝트 이름' } });
    this.input.addEventListener('input', () => {
      const v = this.input.value.trim();
      this.choice = v === '' ? null : { kind: 'new', name: v };
      this.paint();
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void this.submit();
      }
    });
    const bar = contentEl.createDiv({ cls: 'r2p-buttons r2p-footer' });
    this.cancelBtn = bar.createEl('button', { text: '취소' });
    this.cancelBtn.addEventListener('click', () => this.close());
    this.okBtn = bar.createEl('button', { text: '지정', cls: 'mod-cta' });
    this.okBtn.addEventListener('click', () => void this.submit());
    this.paint();
    void this.loadProjects();
  }

  private async loadProjects(): Promise<void> {
    try {
      const deps = this.host.buildDeps();
      this.projects = await listProjects(deps.vault, normalizeRoot(this.host.settings.rootFolder));
    } catch {
      this.projects = [];
    }
    const s = this.o.suggestion?.trim() ?? '';
    if (s !== '' && s !== UNSORTED_PROJECT) {
      const found = this.projects.find((p) => p.toLowerCase() === s.toLowerCase());
      this.choice = found ? { kind: 'existing', name: found } : { kind: 'new', name: s };
      if (!found) this.input.value = s;
    }
    this.paint();
  }

  private paint(): void {
    const list = this.listEl;
    list.empty();
    const sug = this.o.suggestion?.trim().toLowerCase() ?? '';
    if (this.projects.length === 0) {
      list.createDiv({ cls: 'r2p-hint', text: '아직 프로젝트가 없습니다. 아래에 새 이름을 입력하세요.' });
    }
    for (const p of this.projects) {
      const on = this.choice?.kind === 'existing' && this.choice.name === p;
      const b = list.createEl('button', {
        cls: on ? 'r2p-pick-row is-selected' : 'r2p-pick-row',
        attr: { type: 'button', role: 'radio', 'aria-checked': String(on) },
      });
      b.createSpan({ cls: 'r2p-pick-name', text: p });
      if (sug !== '' && p.toLowerCase() === sug) b.createSpan({ cls: 'r2p-pill is-accent', text: '추천' });
      if (on) b.createSpan({ cls: 'r2p-pick-check', text: '✓' });
      b.disabled = this.busy;
      b.addEventListener('click', () => {
        this.choice = { kind: 'existing', name: p };
        this.input.value = '';
        this.paint();
      });
    }
    this.input.disabled = this.busy;
    this.cancelBtn.disabled = this.busy;
    this.okBtn.disabled = this.busy || this.choice === null;
    this.okBtn.setText(this.busy ? '옮기는 중…' : this.choice ? `‘${this.choice.name}’에 지정` : '지정');
  }

  private async submit(): Promise<void> {
    const c = this.choice;
    if (!c || this.busy) return;
    this.busy = true;
    this.paint();
    try {
      const r = await assignMeetingToProject(this.host.buildDeps(), this.o.meetingPath, c.name);
      new Notice(`‘${r.project}’ 프로젝트로 옮겼습니다.${r.created ? ' 새 프로젝트 노트를 만들었습니다.' : ''}`, 6000);
      for (const w of r.warnings) new Notice(w, 10000);
      this.busy = false;
      this.close();
      this.o.onDone?.(r);
    } catch (e) {
      this.busy = false;
      this.paint();
      noticeError('프로젝트를 지정하지 못했습니다', e);
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export function openAssignProject(host: ViewHost, o: AssignOptions): void {
  new AssignProjectModal(host, o).open();
}
