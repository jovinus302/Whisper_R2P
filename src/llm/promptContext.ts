import type { ActionItem, SelectedContext } from '../vault';
import type { Transcript } from '../types';
import { renderTranscriptLines } from '../vault';

const NONE = '(없음)';

/** One open-action line as shown to the model: `- [id] task — owner (due) (출처 note)`. */
export function renderActionForPrompt(a: ActionItem): string {
  let s = `- [${a.id}] ${a.task} — ${a.owner ?? '미정'}${a.owner && a.ownerInferred ? ' (추정)' : ''}`;
  s += ` (기한 ${a.due ?? '없음'})`;
  if (a.sourceNote) s += ` (출처 ${a.sourceNote})`;
  return s;
}

function section(tag: string, body: string): string {
  const t = body.trim();
  return `<${tag}>\n${t === '' ? NONE : t}\n</${tag}>`;
}

/**
 * Renders the background context (never the transcript) with tags so the model can tell background from
 * transcript. `SelectedContext.chars` is the length of this string.
 */
export function renderContextForPrompt(ctx: SelectedContext): string {
  const parts: string[] = [];
  parts.push(section('profile', ctx.profile));
  const inner: string[] = [];
  inner.push(section('project_state', ctx.state));
  inner.push(section('open_actions', ctx.openActions.map(renderActionForPrompt).join('\n')));
  inner.push(section('glossary', ctx.glossary));
  inner.push(
    section('recent_meetings', ctx.recentMeetings.map((m) => `### ${m.name}\n${m.text.trim()}`).join('\n\n')),
  );
  const name = ctx.isUnsorted ? '미분류' : ctx.project;
  parts.push(`<project name="${name.split('"').join("'")}">\n${inner.join('\n')}\n</project>`);
  return parts.join('\n');
}

export function renderTranscriptForPrompt(t: Transcript): string {
  return renderTranscriptLines(t, { includeGaps: true });
}
