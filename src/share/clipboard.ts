/**
 * Text that is copied to the clipboard to be pasted into ChatGPT etc.
 * Pure. The result stands alone: header with title/date/attendees/project, Obsidian syntax stripped.
 */
import type { ClipboardInput, ClipboardKind } from '../vault';
import {
  InvalidInputError,
  UNSORTED_PROJECT,
  formatHms,
  renderActionLine,
  renderTranscriptLines,
  stripObsidian,
} from '../vault';

const DECISIONS_IN_CONTEXT = 20;

function header(input: ClipboardInput): string {
  const fm = input.meeting.frontmatter;
  const when = [fm.date, fm.start ?? ''].filter((s) => s !== '').join(' ');
  const dur = fm.durationMin !== null && fm.durationMin > 0 ? `(${fm.durationMin}분)` : '';
  const whenLine = [when, dur].filter((s) => s !== '').join(' ');
  const attendees = fm.attendees.length > 0 ? fm.attendees.join(', ') : '미상';
  const project = fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : '미분류';
  const lines = [`# 회의: ${fm.title}`];
  if (whenLine !== '') lines.push(`- 일시: ${whenLine}`);
  lines.push(`- 참석자: ${attendees}`);
  lines.push(`- 프로젝트: ${project}`);
  return lines.join('\n');
}

function summaryPart(input: ClipboardInput): string {
  const md = input.meeting.canonical?.markdown ?? '';
  const body = md.trim() === '' ? '(정리본 없음)' : stripObsidian(md);
  return `## 기준 정리본\n${body}`;
}

function requireTranscript(input: ClipboardInput): NonNullable<ClipboardInput['transcript']> {
  if (!input.transcript) throw new InvalidInputError('전사 노트가 없어 전사를 복사할 수 없습니다.');
  return input.transcript;
}

function linesOrNote(lines: string): string {
  return lines.trim() === '' ? '(해당하는 전사 없음)' : lines;
}

function contextPart(input: ClipboardInput): string {
  const p = input.project;
  if (!p) return '(프로젝트 맥락 없음: 미분류 회의)';
  const opts = { withTimestamps: false, withProvenance: false };
  const open = p.actions.filter((a) => !a.done).map((a) => stripObsidian(renderActionLine(a, opts)));
  const decisions = p.decisions
    .slice(-DECISIONS_IN_CONTEXT)
    .map((d) => `- ${d.date} ${d.text.replace(/\s+/g, ' ').trim()}`);
  return [
    `## 프로젝트 맥락: ${p.project}`,
    '### 현재 상태',
    p.state.trim() === '' ? '(없음)' : stripObsidian(p.state),
    '### 열린 액션 아이템',
    open.length > 0 ? open.join('\n') : '(없음)',
    `### 결정 로그 (최근 ${DECISIONS_IN_CONTEXT}개)`,
    decisions.length > 0 ? stripObsidian(decisions.join('\n')) : '(없음)',
  ].join('\n');
}

export function buildClipboardText(kind: ClipboardKind, input: ClipboardInput): string {
  const parts: string[] = [header(input)];
  switch (kind.kind) {
    case 'summary':
      parts.push(summaryPart(input));
      break;
    case 'summary+context':
      parts.push(summaryPart(input));
      parts.push(contextPart(input));
      break;
    case 'transcript': {
      const t = requireTranscript(input);
      parts.push(`## 전사 전문\n${linesOrNote(renderTranscriptLines(t, { includeGaps: true }))}`);
      break;
    }
    case 'transcript-range': {
      const t = requireTranscript(input);
      if (!(kind.toSec > kind.fromSec) || kind.fromSec < 0) {
        throw new InvalidInputError('시간 범위가 올바르지 않습니다.');
      }
      const lines = renderTranscriptLines(t, { fromSec: kind.fromSec, toSec: kind.toSec, includeGaps: true });
      parts.push(`## 전사 (${formatHms(kind.fromSec)}–${formatHms(kind.toSec)})\n${linesOrNote(lines)}`);
      break;
    }
    case 'transcript-speakers': {
      const t = requireTranscript(input);
      if (kind.speakers.length === 0) throw new InvalidInputError('화자를 하나 이상 선택해야 합니다.');
      const lines = renderTranscriptLines(t, { speakers: kind.speakers });
      parts.push(`## 전사 (화자: ${kind.speakers.join(', ')})\n${linesOrNote(lines)}`);
      break;
    }
  }
  return stripObsidian(parts.join('\n\n')).replace(/\s+$/, '') + '\n';
}
