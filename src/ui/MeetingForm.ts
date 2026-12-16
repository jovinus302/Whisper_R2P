import { listProjects } from '../context';
import type { AppDeps } from '../app';
import { listPeople, normalizeRoot } from '../vault';
import { localDateTimeInputValue, parseAttendees } from './util';

export interface MeetingFormValues {
  title: string;
  /** The title is empty or still the prefilled file name: the summarizer may name the meeting. */
  titleAuto: boolean;
  /** '' = decide automatically. */
  project: string;
  attendees: string[];
  startedAt: Date;
  /** Split date/time mode only: false when the time field is empty (startedAt is then the date at 00:00 local). */
  timeKnown?: boolean;
}

const AUTO = '__auto__';
const NEW = '__new__';

/** Title / project / attendees / date fields shared by the recording and pasted-transcript modals. */
export class MeetingForm {
  private titleEl!: HTMLInputElement;
  private projectEl!: HTMLSelectElement;
  private newProjectEl!: HTMLInputElement;
  private attendeesEl!: HTMLInputElement;
  private dateEl!: HTMLInputElement;
  private timeEl: HTMLInputElement | null = null;
  private dateDirty = false;
  private titleDirty = false;
  private suggestEl!: HTMLElement;
  private prefilledTitle: string | null = null;

  constructor(
    private readonly deps: AppDeps,
    private readonly defaults: { title: string; startedAt: Date; splitDateTime?: boolean },
  ) {}

  render(el: HTMLElement): void {
    const row = (label: string): HTMLElement => {
      const r = el.createDiv({ cls: 'r2p-field' });
      r.createEl('label', { text: label });
      return r;
    };
    this.titleEl = row('제목').createEl('input', { type: 'text', placeholder: '비워 두면 회의 내용으로 제목을 정합니다' });
    this.titleEl.value = this.defaults.title;
    this.titleEl.addEventListener('input', () => (this.titleDirty = true));

    const pr = row('프로젝트');
    this.projectEl = pr.createEl('select');
    this.projectEl.createEl('option', {
      value: AUTO,
      text: this.deps.settings.autoCreateProject !== false ? '자동 (맞는 프로젝트가 없으면 새로 만들거나 미분류)' : '자동 (기존 프로젝트 중에서만, 없으면 미분류)',
    });
    this.projectEl.createEl('option', { value: NEW, text: '새 프로젝트…' });
    this.newProjectEl = pr.createEl('input', { type: 'text', placeholder: '새 프로젝트 이름' });
    this.newProjectEl.addClass('r2p-hidden');
    this.projectEl.addEventListener('change', () => {
      this.newProjectEl.toggleClass('r2p-hidden', this.projectEl.value !== NEW);
    });

    const ar = row('참석자 (쉼표로 구분)');
    this.attendeesEl = ar.createEl('input', { type: 'text', placeholder: '예: 김하늘, 이바다' });
    this.suggestEl = ar.createDiv({ cls: 'r2p-chips' });

    if (this.defaults.splitDateTime) {
      const dr = row('일시');
      const pair = dr.createDiv({ cls: 'r2p-datetime-split' });
      this.dateEl = pair.createEl('input', { type: 'date' });
      this.dateEl.value = localDateTimeInputValue(this.defaults.startedAt).slice(0, 10);
      this.timeEl = pair.createEl('input', { type: 'time' });
      this.timeEl.value = '';
      dr.createDiv({ cls: 'r2p-hint', text: '시간은 모르면 비워 두세요.' });
      this.timeEl.addEventListener('input', () => (this.dateDirty = true));
    } else {
      this.dateEl = row('일시').createEl('input', { type: 'datetime-local' });
      this.dateEl.value = localDateTimeInputValue(this.defaults.startedAt);
    }
    this.dateEl.addEventListener('input', () => (this.dateDirty = true));

    void this.loadChoices();
  }

  private async loadChoices(): Promise<void> {
    const root = normalizeRoot(this.deps.settings.rootFolder);
    try {
      const projects = await listProjects(this.deps.vault, root);
      for (const p of projects) {
        const opt = this.projectEl.createEl('option', { value: p, text: p });
        this.projectEl.insertBefore(opt, this.projectEl.children[1]);
      }
    } catch {
      /* no projects yet */
    }
    try {
      const people = await listPeople(this.deps.vault, root);
      for (const name of people.slice(0, 20)) {
        const chip = this.suggestEl.createEl('button', { text: name, cls: 'r2p-chip' });
        chip.type = 'button';
        chip.addEventListener('click', () => {
          const cur = parseAttendees(this.attendeesEl.value);
          if (!cur.includes(name)) cur.push(name);
          this.attendeesEl.value = cur.join(', ');
        });
      }
    } catch {
      /* no people yet */
    }
  }

  /** Restores saved values (a draft). A project that is not in the list becomes a new project name. */
  setValues(v: Partial<MeetingFormValues>): void {
    if (v.title !== undefined) this.titleEl.value = v.title;
    if (v.project !== undefined) {
      const has = Array.from(this.projectEl.options).some((o) => o.value === v.project && o.value !== AUTO && o.value !== NEW);
      if (v.project === '') this.projectEl.value = AUTO;
      else if (has) this.projectEl.value = v.project;
      else {
        this.projectEl.value = NEW;
        this.newProjectEl.value = v.project;
      }
      this.newProjectEl.toggleClass('r2p-hidden', this.projectEl.value !== NEW);
    }
    if (v.attendees !== undefined) this.attendeesEl.value = v.attendees.join(', ');
    if (v.startedAt !== undefined) this.setDate(v.startedAt);
  }

  setTitleIfEmpty(title: string): void {
    if (this.titleEl && this.titleEl.value.trim() === '') {
      this.titleEl.value = title;
      this.prefilledTitle = title;
    }
  }

  setDate(d: Date): void {
    if (!this.dateEl) return;
    if (this.timeEl) {
      const v = localDateTimeInputValue(d);
      this.dateEl.value = v.slice(0, 10);
      this.timeEl.value = v.slice(11, 16);
    } else this.dateEl.value = localDateTimeInputValue(d);
  }

  /** Split mode: sets the date and the time (null = empty). */
  setDateParts(date: string, time: string | null): void {
    if (!this.dateEl) return;
    this.dateEl.value = date;
    if (this.timeEl) this.timeEl.value = time ?? '';
  }

  /** The user edited the date or time field themselves. */
  dateTouched(): boolean {
    return this.dateDirty;
  }

  /** The user typed in the title field themselves. */
  titleTouched(): boolean {
    return this.titleDirty;
  }

  /** A title read from the document: fills the field unless the user typed one; it counts as the user's own (not auto). */
  setTitleDetected(title: string): void {
    if (!this.titleEl || this.titleDirty) return;
    this.titleEl.value = title;
    this.prefilledTitle = null;
  }

  disable(disabled: boolean): void {
    for (const e of [this.titleEl, this.projectEl, this.newProjectEl, this.attendeesEl, this.dateEl, this.timeEl]) if (e) e.disabled = disabled;
  }

  values(): MeetingFormValues {
    const v = this.projectEl.value;
    const project = v === AUTO ? '' : v === NEW ? this.newProjectEl.value.trim() : v;
    let timeKnown: boolean | undefined;
    let parsed: Date;
    if (this.timeEl) {
      timeKnown = this.timeEl.value !== '';
      parsed = this.dateEl.value ? new Date(`${this.dateEl.value}T${timeKnown ? this.timeEl.value : '00:00'}`) : new Date();
    } else parsed = this.dateEl.value ? new Date(this.dateEl.value) : new Date();
    const title = this.titleEl.value.trim();
    return {
      title,
      titleAuto: title === '' || (this.prefilledTitle !== null && title === this.prefilledTitle),
      project,
      attendees: parseAttendees(this.attendeesEl.value),
      startedAt: Number.isNaN(parsed.getTime()) ? new Date() : parsed,
      ...(timeKnown !== undefined ? { timeKnown } : {}),
    };
  }
}
