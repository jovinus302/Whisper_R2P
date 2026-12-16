/** Pure render/parse of the whole meeting note (frontmatter, canonical block, analyses, history). */
import type { MeetingMeta } from '../types';
import {
  BLOCK,
  escapePayload,
  findBlock,
  findBlocks,
  metaLine,
  parseEntries,
  parseMetaLine,
  renderBlock,
  renderEntry,
  unescapePayload,
} from './blocks';
import type {
  AnalysisEntry,
  AnalysisOrigin,
  CanonicalFormat,
  CanonicalOrigin,
  CanonicalRecord,
  HistoryEntry,
  HistoryReason,
  MeetingDoc,
  MeetingFrontmatter,
} from './model';
import { NoteParseError, PIPELINE_VERSION, SPEAKER_LABEL_RE, UNSORTED_PROJECT } from './model';
import { joinPath, noteNameFromPath, unwikilink } from './paths';
import { parseCanonicalBody } from './summaryMarkdown';
import { parseFrontmatter, renderFrontmatter } from './yaml';

export interface NewMeetingNoteInput {
  name: string;
  meta: MeetingMeta;
  project: string;
  suggestedProject?: string;
  meetingKind?: { name: string; auto: boolean } | null;
  titleAuto?: boolean;
  projectAuto?: boolean;
  attendees: string[];
  attendeesInferred: boolean;
  transcriptName: string | null;
  transcription: string;
  summaryModel: string;
  summarySpeakers?: 'generic';
  canonical: CanonicalRecord;
}

// ---------------------------------------------------------------- labels

function oneLine(s: string): string {
  return s.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** 'YYYY-MM-DDTHH:mm:ss' -> 'YYYY-MM-DD HH:mm'. */
export function shortDateTime(iso: string): string {
  return iso.replace('T', ' ').slice(0, 16);
}

export function originLabel(origin: AnalysisOrigin): string {
  if (origin.kind === 'asked') return `플러그인 질문 (${oneLine(origin.model)}, ${origin.scope === 'summary' ? '정리본' : '전사'})`;
  const base =
    origin.source === 'chatgpt' ? 'ChatGPT에서 붙여넣음' : origin.source === 'claude' ? 'Claude에서 붙여넣음' : '외부에서 붙여넣음';
  return origin.label !== null && oneLine(origin.label) !== '' ? `${base} (${oneLine(origin.label)})` : base;
}

export function canonicalOriginLabel(origin: CanonicalOrigin): string {
  switch (origin.kind) {
    case 'pipeline':
      if (origin.source === 'minutes') return origin.mode === 'verbatim' ? '가져온 회의록 (원문 그대로)' : `가져온 회의록 정리 (${oneLine(origin.model)})`;
      return oneLine(origin.model);
    case 'promoted':
      return `${originLabel(origin.from)}에서 승격`;
    case 'placeholder':
      return '요약 생성 실패';
  }
}

function isAnalysisOrigin(v: unknown): v is AnalysisOrigin {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (o.kind === 'pasted') return o.source === 'chatgpt' || o.source === 'claude' || o.source === 'other';
  if (o.kind === 'asked') return typeof o.model === 'string' && (o.scope === 'summary' || o.scope === 'transcript');
  return false;
}

function isCanonicalOrigin(v: unknown): v is CanonicalOrigin {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== 'string') return false;
  if (o.kind === 'pipeline') return typeof o.model === 'string';
  if (o.kind === 'promoted') return typeof o.analysisId === 'string' && isAnalysisOrigin(o.from);
  if (o.kind === 'placeholder') return typeof o.reason === 'string';
  return false;
}

// ---------------------------------------------------------------- canonical block

function canonicalHeader(origin: CanonicalOrigin): string {
  switch (origin.kind) {
    case 'pipeline':
      if (origin.source === 'minutes') {
        return origin.mode === 'verbatim'
          ? `> [!abstract] 기준 정리본 · 가져온 회의록 (원문 그대로) · ${shortDateTime(origin.at)}`
          : `> [!abstract] 기준 정리본 · 가져온 회의록 정리 · ${oneLine(origin.model)} · ${shortDateTime(origin.at)}`;
      }
      return `> [!abstract] 기준 정리본 · ${oneLine(origin.model)} · ${shortDateTime(origin.at)}`;
    case 'promoted':
      return `> [!abstract] 기준 정리본 · ${originLabel(origin.from)} 에서 승격 · ${shortDateTime(origin.at)}`;
    case 'placeholder':
      return `> [!warning] 요약 생성 실패 · ${shortDateTime(origin.at)}`;
  }
}

export function renderCanonicalBlockContent(record: CanonicalRecord): string {
  return [
    metaLine({ v: 1, format: record.format, origin: record.origin }),
    canonicalHeader(record.origin),
    '',
    escapePayload(record.markdown),
  ].join('\n');
}

export function parseCanonicalBlockContent(content: string): CanonicalRecord | null {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const meta = parseMetaLine(lines[0] ?? '');
  if (!meta || typeof meta !== 'object') return null;
  const m = meta as { format?: unknown; origin?: unknown };
  if (m.format !== 'structured' && m.format !== 'markdown') return null;
  if (!isCanonicalOrigin(m.origin)) return null;
  const format: CanonicalFormat = m.format;
  const markdown = unescapePayload(lines.slice(3).join('\n'));
  return {
    origin: m.origin,
    format,
    markdown,
    summary: format === 'structured' ? parseCanonicalBody(markdown) : null,
  };
}

// ---------------------------------------------------------------- entries

export function renderAnalysisEntry(entry: AnalysisEntry): string {
  const q = entry.question === null ? '' : oneLine(entry.question.split('\n')[0]).slice(0, 200);
  return renderEntry(
    { id: entry.id, origin: entry.origin, question: entry.question, date: entry.date, model: entry.model },
    `> [!note]+ 추가 분석 · ${originLabel(entry.origin)} · ${shortDateTime(entry.date)}`,
    [`**질문**: ${q === '' ? '(없음)' : q}`],
    entry.text,
  );
}

export function renderHistoryEntry(entry: HistoryEntry): string {
  return renderEntry(
    {
      id: entry.id,
      replacedAt: entry.replacedAt,
      reason: entry.reason,
      previousOrigin: entry.previous.origin,
      previousFormat: entry.previous.format,
    },
    `> [!quote]- 이전 기준 정리본 · ${canonicalOriginLabel(entry.previous.origin)} · ${shortDateTime(entry.replacedAt)} 교체 (${
      entry.reason === 'promote' ? '승격' : entry.reason === 'correct' ? '수정' : '재정리'
    })`,
    [],
    entry.previous.markdown,
  );
}

// ---------------------------------------------------------------- new note

export function renderNewMeetingNote(input: NewMeetingNoteInput): string {
  const { meta } = input;
  const real = (n: string): string => (SPEAKER_LABEL_RE.test(n.trim()) ? n : `[[${n}]]`);
  const fm = renderFrontmatter([
    ['type', 'meeting'],
    ['date', meta.date],
    ['start', meta.startTime],
    ['duration_min', meta.durationMin !== undefined && meta.durationMin > 0 ? meta.durationMin : undefined],
    ['title', meta.title],
    ['title_auto', input.titleAuto ? true : undefined],
    ['project', input.project === UNSORTED_PROJECT ? UNSORTED_PROJECT : `[[${input.project}]]`],
    ['project_auto', input.projectAuto && input.project !== UNSORTED_PROJECT ? true : undefined],
    ['suggested_project', input.project === UNSORTED_PROJECT && input.suggestedProject ? input.suggestedProject : undefined],
    ['meeting_kind', input.meetingKind?.name],
    ['meeting_kind_auto', input.meetingKind?.auto ? true : undefined],
    ['attendees', input.attendees.map(real)],
    ['attendees_inferred', input.attendeesInferred],
    ['tags', ['meeting']],
    ['transcript', input.transcriptName === null ? undefined : `[[${input.transcriptName}]]`],
    ['source_kind', meta.sourceKind],
    ['role_map', meta.roleMap && Object.keys(meta.roleMap).length > 0 ? Object.entries(meta.roleMap).map(([r, n]) => `${r}=${n}`) : undefined],
    ['source_file', meta.sourceFile],
    ['fingerprint', meta.fingerprint],
    ['transcription', input.transcription],
    ['summary_model', input.summaryModel],
    ['summary_speakers', input.summarySpeakers],
    ['status', 'auto'],
    ['pipeline_version', PIPELINE_VERSION],
  ]);
  const title = oneLine(meta.title) || input.name;
  return (
    `${fm}# ${title}\n\n` +
    `${renderBlock(BLOCK.canonical, renderCanonicalBlockContent(input.canonical))}\n\n` +
    `## 추가 분석\n\n${renderBlock(BLOCK.analyses, '')}\n\n` +
    `## 정리 이력\n\n${renderBlock(BLOCK.history, '')}\n\n` +
    `## 메모\n\n`
  );
}

// ---------------------------------------------------------------- parse

function str(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return null;
}

function parseRoleMapList(items: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const it of items) {
    const i = it.indexOf('=');
    if (i <= 0) continue;
    const role = it.slice(0, i).trim();
    const name = it.slice(i + 1).trim();
    if (role !== '' && name !== '') out[role] = name;
  }
  return out;
}

function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  const s = str(v);
  return s === null || s === '' ? [] : [s];
}

function rootOfMeetingPath(path: string): string {
  const idx = path.indexOf('Meetings/');
  if (idx < 0) return '';
  const head = path.slice(0, idx);
  return head.replace(/\/+$/, '');
}

export function parseMeetingNote(path: string, text: string): MeetingDoc {
  const fm = parseFrontmatter(text);
  if (!fm.present || fm.data.type !== 'meeting') throw new NoteParseError(path, 'not a meeting note (frontmatter type is not "meeting")');
  findBlocks(text, path); // validates markers

  const d = fm.data;
  const warnings: string[] = [];
  const transcriptName = str(d.transcript) !== null && str(d.transcript) !== '' ? unwikilink(str(d.transcript) as string) : null;
  const frontmatter: MeetingFrontmatter = {
    date: str(d.date) ?? '',
    start: str(d.start),
    durationMin: typeof d.duration_min === 'number' ? d.duration_min : null,
    title: str(d.title) ?? noteNameFromPath(path),
    titleAuto: d.title_auto === true,
    projectAuto: d.project_auto === true,
    movingFrom: str(d.moving_from) !== null && str(d.moving_from) !== '' ? unwikilink(str(d.moving_from) as string) : null,
    project: str(d.project) !== null && str(d.project) !== '' ? unwikilink(str(d.project) as string) : null,
    meetingKind: str(d.meeting_kind)?.trim() || null,
    meetingKindAuto: d.meeting_kind_auto === true,
    ...(str(d.suggested_project)?.trim() ? { suggestedProject: (str(d.suggested_project) as string).trim() } : {}),
    ...(d.summary_stale === 'speakers' ? { summaryStale: 'speakers' as const } : {}),
    ...(d.summary_speakers === 'generic' ? { summarySpeakers: 'generic' as const } : {}),
    ...(d.source_kind === 'minutes' ? { sourceKind: 'minutes' as const } : {}),
    ...(Array.isArray(d.role_map) && d.role_map.length > 0 ? { roleMap: parseRoleMapList(d.role_map.map((x) => String(x))) } : {}),
    attendees: strList(d.attendees).map((a) => unwikilink(a)),
    attendeesInferred: d.attendees_inferred === true,
    termFixes: Array.isArray(d.term_fixes) ? d.term_fixes.map((x) => String(x)) : [],
    transcript: transcriptName,
    sourceFile: str(d.source_file),
    fingerprint: str(d.fingerprint),
    transcription: str(d.transcription),
    summaryModel: str(d.summary_model),
    status: d.status === 'reviewed' ? 'reviewed' : 'auto',
    pipelineVersion: typeof d.pipeline_version === 'number' ? d.pipeline_version : null,
  };

  let canonical: CanonicalRecord | null = null;
  const cb = findBlock(text, BLOCK.canonical, path);
  if (cb && cb.content.trim() !== '') {
    canonical = parseCanonicalBlockContent(cb.content);
    if (!canonical) warnings.push('canonical block could not be parsed (missing or invalid meta line)');
  }

  const analyses: AnalysisEntry[] = [];
  const ab = findBlock(text, BLOCK.analyses, path);
  if (ab) {
    const r = parseEntries(ab.content, 1);
    for (const e of r.entries) {
      const m = e.meta as Record<string, unknown>;
      if (!isAnalysisOrigin(m.origin) || typeof m.date !== 'string') {
        warnings.push(`analysis entry ${e.meta.id} has invalid metadata; skipped`);
        continue;
      }
      analyses.push({
        id: e.meta.id,
        origin: m.origin,
        question: typeof m.question === 'string' ? m.question : null,
        date: m.date,
        model: typeof m.model === 'string' ? m.model : null,
        text: e.body,
      });
    }
    for (const b of r.broken) warnings.push(`unparseable analysis entry skipped: ${b.slice(0, 60)}`);
    if (r.stray.length > 0) warnings.push('unrecognised text inside analyses block ignored');
  }

  const history: HistoryEntry[] = [];
  const hb = findBlock(text, BLOCK.history, path);
  if (hb) {
    const r = parseEntries(hb.content, 0);
    for (const e of r.entries) {
      const m = e.meta as Record<string, unknown>;
      const reason: HistoryReason | null =
        m.reason === 'promote' ? 'promote' : m.reason === 'reprocess' ? 'reprocess' : m.reason === 'correct' ? 'correct' : null;
      if (!isCanonicalOrigin(m.previousOrigin) || (m.previousFormat !== 'structured' && m.previousFormat !== 'markdown') || reason === null || typeof m.replacedAt !== 'string') {
        warnings.push(`history entry ${e.meta.id} has invalid metadata; skipped`);
        continue;
      }
      history.push({
        id: e.meta.id,
        replacedAt: m.replacedAt,
        reason,
        previous: {
          origin: m.previousOrigin,
          format: m.previousFormat,
          markdown: e.body,
          summary: m.previousFormat === 'structured' ? parseCanonicalBody(e.body) : null,
        },
      });
    }
    for (const b of r.broken) warnings.push(`unparseable history entry skipped: ${b.slice(0, 60)}`);
  }

  let transcriptPath: string | null = null;
  if (transcriptName !== null) {
    const dm = /^(\d{4})-(\d{2})-\d{2}/.exec(transcriptName);
    if (dm) transcriptPath = joinPath(rootOfMeetingPath(path), 'Transcripts', dm[1], dm[2], `${transcriptName}.md`);
  }

  return { path, name: noteNameFromPath(path), frontmatter, canonical, analyses, history, transcriptPath, warnings };
}
