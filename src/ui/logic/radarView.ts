/** Pure view logic of the 리뷰 레이더 screen and the review backfill modal. */
import type { ReviewBackfillItem } from '../../app/review';
import type { CriterionStat } from '../../review/aggregate';
import { IMPORTANCES, IMPORTANCE_LABELS, projectLabel, type Importance, type InsightEntry, type ParsedPreReview } from '../../review/model';
import { normalizeForCompare } from '../../vault/markdown';

export interface InsightRow {
  importance: Importance;
  title: string;
  otherReview: string;
  whyApplies: string;
  response: string;
  source: string;
  sourceTitle: string;
  /** '미분류' for Unsorted. */
  sourceProject: string;
  date: string;
  signalNote: string;
}

export interface InsightGroup {
  importance: Importance;
  label: string;
  rows: InsightRow[];
}

/** High -> low, empty groups left out; rows keep the entries' order (newest source first). */
export function groupInsights(entries: InsightEntry[]): InsightGroup[] {
  const sorted = [...entries].sort((a, b) => (a.source < b.source ? 1 : a.source > b.source ? -1 : 0));
  const groups: InsightGroup[] = [];
  for (const importance of IMPORTANCES) {
    const rows: InsightRow[] = [];
    for (const e of sorted) {
      for (const i of e.insights) {
        if (i.importance !== importance) continue;
        rows.push({
          importance,
          title: i.title,
          otherReview: i.otherReview,
          whyApplies: i.whyApplies,
          response: i.response,
          source: e.source,
          sourceTitle: e.sourceTitle,
          sourceProject: projectLabel(e.sourceProject),
          date: e.date,
          signalNote: e.signalNote,
        });
      }
    }
    if (rows.length > 0) groups.push({ importance, label: IMPORTANCE_LABELS[importance], rows });
  }
  return groups;
}

/** Expected questions of the newest entries first, duplicates (normalised) removed. */
export function collectQuestions(entries: InsightEntry[], max = 8): { text: string; source: string }[] {
  const sorted = [...entries].sort((a, b) => (a.source < b.source ? 1 : a.source > b.source ? -1 : 0));
  const out: { text: string; source: string }[] = [];
  const seen = new Set<string>();
  for (const e of sorted) {
    for (const q of e.questions) {
      const k = normalizeForCompare(q);
      if (k === '' || seen.has(k)) continue;
      seen.add(k);
      out.push({ text: q, source: e.source });
      if (out.length >= max) return out;
    }
  }
  return out;
}

export function insightCountText(entries: InsightEntry[]): string {
  const n = entries.reduce((s, e) => s + e.insights.length, 0);
  if (n === 0) return '아직 이 프로젝트에 적용할 다른 리뷰의 지적이 없습니다.';
  return `다른 리뷰 ${entries.length}건에서 ${n}개의 시사점`;
}

/** '사전 리뷰 2026-12-01 · 실제 리뷰와 비교함' or null. */
export function preReviewLine(p: ParsedPreReview | null): string | null {
  if (!p) return null;
  const date = p.created.slice(0, 10);
  if (!p.outcome) return `최근 사전 리뷰 ${date}`;
  return `최근 사전 리뷰 ${date} · 실제 리뷰와 비교함 (맞힘 ${p.outcome.matched.length}, 놓침 ${p.outcome.missed.length}, 예상 밖 ${p.outcome.unexpected.length})`;
}

export function criterionLine(c: CriterionStat): string {
  const who = c.reviewers.length > 0 ? ` · ${c.reviewers.slice(0, 3).join(', ')}${c.reviewers.length > 3 ? ' 외' : ''}` : '';
  return `신호 ${c.signals} · 회의 ${c.meetings.length}${who}`;
}

/** Checked by default: meetings with a summary and no signal note yet. */
export function backfillDefaults(items: ReviewBackfillItem[]): Set<string> {
  return new Set(items.filter((i) => i.skip === null && !i.hasSignals).map((i) => i.path));
}

/** Rough model-call count shown before the backfill starts. */
export function backfillCostText(selected: number, myProjects: number): string {
  if (selected === 0) return '고른 회의가 없습니다.';
  const extra = myProjects > 0 ? ` + 리뷰 내용이 있는 다른 프로젝트 회의마다 최대 ${myProjects}회` : '';
  return `회의 ${selected}개 · 모델 호출 ${selected}회${extra}`;
}
