import { Menu, Notice } from 'obsidian';
import { loadRadar, setMyProjects, type RadarModel, type RadarProject } from '../../app/review';
import { intelligencePaths, meetingNotePath, normalizeRoot, signalNotePath } from '../../vault';
import {
  collectQuestions,
  criterionLine,
  groupInsights,
  insightCountText,
  preReviewLine,
  type InsightRow,
} from '../logic/radarView';
import { noticeError, renderError } from '../util';
import { emptyState, iconButton, pill, section, textButton } from './dom';
import { onPreReviewChange, preReviewError, preReviewRunning, startPreReview } from './preReviewRun';
import { openReviewBackfill } from './ReviewBackfillModal';
import type { Screen, ScreenContext } from './types';

const RELOAD_DEBOUNCE_MS = 500;
const CRITERIA_SHOWN = 8;

/** 리뷰 레이더: for each of the user's projects, what other projects' reviews mean for it, expected questions, pre-reviews. */
export class RadarScreen implements Screen {
  private model: RadarModel | null = null;
  private bodyEl: HTMLElement | null = null;
  private disposed = false;
  private seq = 0;
  private timer: number | null = null;
  private picking = false;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly ctx: ScreenContext) {}

  async render(): Promise<void> {
    const { ctx } = this;
    const root = ctx.root;
    root.empty();
    const header = root.createDiv({ cls: 'r2p-header r2p-mhead' });
    const top = header.createDiv({ cls: 'r2p-topbar' });
    iconButton(top, 'arrow-left', '목록으로', () => ctx.up());
    top.createSpan({ cls: 'r2p-topbar-title is-visible', text: '리뷰 레이더' });
    const actions = top.createDiv({ cls: 'r2p-topbar-actions' });
    textButton(actions, '평가 기준', () => this.openCriteria(), { icon: 'list-checks', cls: 'r2p-open-note' });
    iconButton(actions, 'more-vertical', '더 보기', (e) => this.showMore(e));
    this.bodyEl = root.createDiv({ cls: 'r2p-body r2p-radar' });
    // a pre-review started or finished (here or from the command): repaint, and reload once it is written
    this.unsubscribe = onPreReviewChange(() => {
      if (this.disposed) return;
      this.paint();
      void this.load(true);
    });
    await this.load(false);
  }

  onFilesChanged(changedPaths: Set<string>, deleted: Set<string>, renamed: Map<string, string>): void {
    const dir = intelligencePaths(normalizeRoot(this.ctx.host.settings.rootFolder)).dir + '/';
    const all = [...changedPaths, ...deleted, ...renamed.keys(), ...renamed.values()];
    if (!all.some((p) => p.startsWith(dir))) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.load(true);
    }, RELOAD_DEBOUNCE_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private showMore(e: MouseEvent): void {
    const { host } = this.ctx;
    const m = new Menu();
    m.addItem((i) => i.setTitle('기존 회의에서 리뷰 신호 추출').setIcon('history').onClick(() => openReviewBackfill(host, () => void this.load(true))));
    m.addItem((i) =>
      i.setTitle('내 프로젝트 고르기').setIcon('folder-check').onClick(() => {
        this.picking = true;
        this.paint();
      }),
    );
    m.addItem((i) => i.setTitle('설정').setIcon('settings').onClick(() => host.actions.openSettings()));
    m.addItem((i) => i.setTitle('새로고침').setIcon('refresh-cw').onClick(() => void this.load(false)));
    m.showAtMouseEvent(e);
  }

  private async load(silent: boolean): Promise<void> {
    const body = this.bodyEl;
    if (!body) return;
    const seq = ++this.seq;
    if (!silent) {
      body.empty();
      for (let i = 0; i < 3; i++) body.createDiv({ cls: 'r2p-skel' });
    }
    try {
      const m = await loadRadar(this.ctx.host.buildDeps());
      if (this.disposed || seq !== this.seq) return;
      this.model = m;
      this.paint();
    } catch (e) {
      if (this.disposed || seq !== this.seq) return;
      body.empty();
      renderError(body, e, { retry: () => void this.load(false) });
    }
  }

  // ---------------------------------------------------------------- view

  private paint(): void {
    const body = this.bodyEl;
    const m = this.model;
    if (!body || !m) return;
    const scroll = this.ctx.scrollEl.scrollTop;
    body.empty();
    if (!m.enabled) {
      const b = body.createDiv({ cls: 'r2p-banner r2p-banner-warn' });
      b.createSpan({ text: '새 회의의 리뷰 신호 분석이 설정에서 꺼져 있습니다.' });
      textButton(b, '설정 열기', () => this.ctx.host.actions.openSettings());
    }
    if (m.signalNotes === 0) {
      const b = body.createDiv({ cls: 'r2p-banner' });
      b.createSpan({ text: '아직 리뷰 신호가 없습니다. 새로 처리하는 회의에서 자동으로 쌓이고, 이미 있는 회의에서도 뽑을 수 있습니다.' });
      textButton(b, '기존 회의에서 리뷰 신호 추출', () => openReviewBackfill(this.ctx.host, () => void this.load(true)));
    }
    if (this.picking || m.myProjects.length === 0) this.paintPicker(body, m);
    else for (const p of m.myProjects) this.paintProject(body, p);
    this.paintCriteria(body, m);
    this.ctx.scrollEl.scrollTop = scroll;
  }

  private paintPicker(body: HTMLElement, m: RadarModel): void {
    const s = section(body, '내 프로젝트', { icon: 'folder-check', cls: 'r2p-radar-picker' });
    s.createDiv({
      cls: 'r2p-hint',
      text: '내가 맡은 프로젝트를 고르세요. 다른 프로젝트의 리뷰에서 나온 지적이 이 프로젝트에 어떤 의미인지 회의를 처리할 때마다 자동으로 정리합니다.',
    });
    if (m.projects.length === 0) {
      emptyState(s, '아직 프로젝트가 없습니다.', '회의를 처리하면 프로젝트가 생깁니다.');
      return;
    }
    const chosen = new Set(m.myProjects.map((p) => p.project));
    const list = s.createDiv({ cls: 'r2p-pick-list' });
    for (const name of m.projects) {
      const row = list.createEl('label', { cls: 'r2p-backfill-row' });
      const cb = row.createEl('input', { type: 'checkbox' });
      cb.checked = chosen.has(name);
      cb.addEventListener('change', () => {
        if (cb.checked) chosen.add(name);
        else chosen.delete(name);
      });
      row.createSpan({ cls: 'r2p-backfill-title', text: name });
    }
    const bar = s.createDiv({ cls: 'r2p-buttons' });
    if (m.myProjects.length > 0) {
      textButton(bar, '취소', () => {
        this.picking = false;
        this.paint();
      });
    }
    textButton(
      bar,
      '저장',
      async () => {
        try {
          await setMyProjects(this.ctx.host.buildDeps(), m.projects.filter((p) => chosen.has(p)));
          this.picking = false;
          await this.load(true);
        } catch (e) {
          noticeError('내 프로젝트를 저장하지 못했습니다', e);
        }
      },
      { cta: true },
    );
  }

  private paintProject(body: HTMLElement, p: RadarProject): void {
    const s = section(body, p.project, { icon: 'radar', cls: 'r2p-radar-project' });
    if (!p.exists) s.createDiv({ cls: 'r2p-banner r2p-banner-warn', text: '이 이름의 프로젝트 노트가 없습니다. ‘내 프로젝트 고르기’에서 다시 골라 주세요.' });
    if (p.error !== null) {
      // one broken note is an error row; the rest of the screen still works
      const b = s.createDiv({ cls: 'r2p-errorbox r2p-errorbox-msg', attr: { role: 'alert' } });
      b.createSpan({ text: `레이더 노트의 관리 블록이 깨져 읽지 못했습니다. 노트를 열어 r2p 표시 줄을 되돌리거나 노트를 지우면 다시 만들어집니다. (${p.error})` });
      if (p.insightPath !== '') {
        const open = b.createEl('button', { cls: 'r2p-link-btn', text: '노트 열기', attr: { type: 'button' } });
        open.addEventListener('click', () => this.ctx.host.actions.openNoteFile(p.insightPath));
      }
    } else {
      s.createDiv({ cls: 'r2p-hint', text: insightCountText(p.entries) });
    }

    const pre = s.createDiv({ cls: 'r2p-radar-pre' });
    const line = preReviewLine(p.latestPreReview);
    if (line && p.latestPreReview) {
      const path = p.latestPreReview.path;
      const b = pre.createEl('button', { cls: 'r2p-link-btn', text: line, attr: { type: 'button' } });
      b.addEventListener('click', () => this.ctx.host.actions.openNoteFile(path));
    }
    const busy = preReviewRunning(p.project);
    const btn = textButton(pre, busy ? '사전 리뷰 만드는 중…' : '사전 리뷰 만들기', () => void startPreReview(this.ctx.host, p.project), { cta: true, icon: 'clipboard-check' });
    btn.disabled = busy || !p.exists;
    if (busy) pre.createDiv({ cls: 'r2p-hint', attr: { 'aria-live': 'polite' }, text: '프로젝트 맥락과 쌓인 평가 기준으로 점검하고 있습니다 (보통 1~2분).' });
    const err = preReviewError(p.project);
    if (err !== null && !busy) pre.createDiv({ cls: 'r2p-errorbox r2p-errorbox-msg', text: `사전 리뷰를 만들지 못했습니다: ${err}` });

    for (const g of groupInsights(p.entries)) {
      const head = s.createDiv({ cls: 'r2p-radar-group' });
      pill(head, `${g.label} ${g.rows.length}`, g.importance === 'high' ? 'error' : g.importance === 'medium' ? 'warn' : 'muted');
      for (const r of g.rows) this.paintInsight(s, r);
    }

    const qs = collectQuestions(p.entries);
    if (qs.length > 0) {
      s.createDiv({ cls: 'r2p-section-title r2p-radar-sub', text: '다음 리뷰에서 나올 만한 질문' });
      const ul = s.createEl('ul', { cls: 'r2p-radar-questions' });
      for (const q of qs) ul.createEl('li', { text: q.text });
    }
    if (p.entries.length > 0) {
      const b = s.createEl('button', { cls: 'r2p-link-btn', text: '레이더 노트 열기', attr: { type: 'button' } });
      b.addEventListener('click', () => this.ctx.host.actions.openNoteFile(p.insightPath));
    }
  }

  private paintInsight(parent: HTMLElement, r: InsightRow): void {
    const card = parent.createDiv({ cls: 'r2p-card r2p-radar-card' });
    card.createDiv({ cls: 'r2p-card-title', text: r.title });
    // label column of a fixed width so the values line up (stacked on narrow screens, see styles.css)
    const fields = card.createDiv({ cls: 'r2p-radar-fields' });
    const field = (label: string, text: string): void => {
      if (text.trim() === '') return;
      fields.createDiv({ cls: 'r2p-radar-label', text: label });
      fields.createDiv({ cls: 'r2p-radar-value', text });
    };
    field('다른 리뷰', r.otherReview);
    field('내 프로젝트에 적용', r.whyApplies);
    field('권장 대응', r.response);
    const foot = card.createDiv({ cls: 'r2p-radar-foot' });
    const src = foot.createEl('button', {
      cls: 'r2p-link-btn r2p-source-link',
      text: `${r.date} ${r.sourceTitle} · ${r.sourceProject}`,
      attr: { type: 'button', title: r.source },
    });
    src.addEventListener('click', () => this.openMeeting(r.source));
    const sig = foot.createEl('button', { cls: 'r2p-link-btn', text: '리뷰 신호', attr: { type: 'button' } });
    sig.addEventListener('click', () => this.ctx.host.actions.openNoteFile(signalNotePath(this.root(), r.source)));
  }

  private paintCriteria(body: HTMLElement, m: RadarModel): void {
    if (m.criteria.length === 0) return;
    const s = section(body, `평가 기준 ${m.criteria.length}개`, { icon: 'list-checks', cls: 'r2p-radar-criteria' });
    for (const c of m.criteria.slice(0, CRITERIA_SHOWN)) {
      const row = s.createDiv({ cls: 'r2p-radar-criterion' });
      row.createSpan({ cls: 'r2p-radar-criterion-name', text: c.name });
      row.createSpan({ cls: 'r2p-hint', text: criterionLine(c) });
      if (c.definition !== '') row.createDiv({ cls: 'r2p-hint', text: c.definition });
    }
    if (m.criteriaExists) {
      const b = s.createEl('button', { cls: 'r2p-link-btn', text: m.criteria.length > CRITERIA_SHOWN ? `전체 ${m.criteria.length}개 보기` : '기준 노트 열기', attr: { type: 'button' } });
      b.addEventListener('click', () => this.openCriteria());
    }
  }

  // ---------------------------------------------------------------- actions

  private root(): string {
    return normalizeRoot(this.ctx.host.settings.rootFolder);
  }

  private openMeeting(name: string): void {
    const row = this.ctx.host.index.rows().find((r) => r.name === name);
    let path = row?.path ?? null;
    if (path === null) {
      try {
        path = meetingNotePath(this.root(), name);
      } catch {
        return;
      }
    }
    this.ctx.navigate({ screen: 'meeting', path, tab: 'summary' }, 'push');
  }

  private openCriteria(): void {
    if (!this.model?.criteriaExists) {
      new Notice('아직 평가 기준 노트가 없습니다. 리뷰 신호가 쌓이면 만들어집니다.');
      return;
    }
    this.ctx.host.actions.openNoteFile(this.model.criteriaPath);
  }
}
