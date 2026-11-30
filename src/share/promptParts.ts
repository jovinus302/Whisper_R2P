/** Shared prompt-building fragments for advise and ask (data-tag wrapping, project rendering). */
import type { MeetingDoc, ProjectContext } from '../vault';
import { UNSORTED_PROJECT, stripObsidian } from '../vault';

export const NONE_TEXT = '(없음)';

/** Makes a value safe inside a double-quoted XML-like attribute (single line, no double quotes). */
export function attrValue(s: string): string {
  return s.replace(/\s+/g, ' ').trim().split('"').join("'");
}

/** Neutralises closing tags of data sections so inserted text cannot end its own section early. */
export function escapeClosingTag(text: string, tag: string): string {
  return text.split(`</${tag}`).join(`<\\/${tag}`);
}

export function renderMeetingTag(meeting: MeetingDoc): string {
  const fm = meeting.frontmatter;
  const project = fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : '미분류';
  return [
    '<meeting>',
    `제목: ${fm.title}`,
    `일시: ${[fm.date, fm.start ?? ''].filter((s) => s !== '').join(' ')}`,
    `참석자: ${fm.attendees.length > 0 ? fm.attendees.join(', ') : '미상'}`,
    `프로젝트: ${project}`,
    '</meeting>',
  ].join('\n');
}

export function renderCanonicalTag(meeting: MeetingDoc): string {
  const md = meeting.canonical?.markdown ?? '';
  const body = md.trim() === '' ? NONE_TEXT : stripObsidian(md);
  return `<canonical_summary>\n${escapeClosingTag(body, 'canonical_summary')}\n</canonical_summary>`;
}

function ownerText(owner: string | null, inferred: boolean): string {
  if (!owner) return '미정';
  return inferred ? `${owner} (추정)` : owner;
}

export function renderOpenActionLines(project: ProjectContext): string {
  return project.actions
    .filter((a) => !a.done)
    .map((a) => `- [${a.id}] ${a.task} — ${ownerText(a.owner, a.ownerInferred)} (기한 ${a.due ?? '없음'})`)
    .join('\n');
}

/** `<project>` with state, open actions and (optionally) the last N decision lines; null project -> the no-project note. */
export function renderProjectTag(project: ProjectContext | null, decisionCount: number): string {
  if (!project) return '<project>(미분류 회의: 프로젝트 맥락 없음)</project>';
  const decisions = decisionCount > 0 ? project.decisions.slice(-decisionCount) : [];
  const parts = [
    `<project name="${attrValue(project.project)}">`,
    '<state>',
    project.state.trim() === '' ? NONE_TEXT : project.state.trim(),
    '</state>',
    '<open_actions>',
    renderOpenActionLines(project) || NONE_TEXT,
    '</open_actions>',
  ];
  if (decisionCount > 0) {
    parts.push(
      '<decision_log>',
      decisions.map((d) => `- ${d.date} ${d.text.replace(/\s+/g, ' ').trim()}`).join('\n') || NONE_TEXT,
      '</decision_log>',
    );
  }
  parts.push('</project>');
  return parts.join('\n');
}
