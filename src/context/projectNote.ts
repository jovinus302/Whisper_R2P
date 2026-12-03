import type { DecisionLogEntry, MeetingLink, ProjectContext, StateHistoryEntry, ActionItem, IsoDate } from '../vault';
import {
  BLOCK,
  escapePayload,
  findBlock,
  localDate,
  parseActionList,
  parseEntries,
  parseFrontmatter,
  parseMetaLine,
  renderBlock,
  renderFrontmatter,
  unescapePayload,
  unwikilink,
  wikilink,
} from '../vault';

export const PROJECT_HEADINGS = {
  state: '현재 상태',
  actions: '열린 액션 아이템',
  decisions: '결정 로그',
  meetings: '회의 목록',
  stateHistory: '이전 상태',
  glossary: '용어집',
  memo: '메모',
} as const;

/** Template line of the glossary section; a glossary containing only this counts as empty. */
export const GLOSSARY_TEMPLATE_LINE = '- 용어: 설명';

export function renderNewProjectNote(project: string, now: Date, opts: { autoCreatedFrom?: string } = {}): string {
  const fm = renderFrontmatter([
    ['type', 'project-context'],
    ['project', project],
    ['updated', localDate(now)],
    ['last_meeting', null],
    ...(opts.autoCreatedFrom !== undefined
      ? ([
          ['auto_created', true],
          ['auto_created_from', `[[${opts.autoCreatedFrom}]]`],
        ] as Array<[string, true | string]>)
      : []),
  ]);
  const block = (name: string, heading: string): string => `## ${heading}\n\n${renderBlock(name, '')}\n\n`;
  return (
    fm +
    `# ${project}\n\n` +
    block(BLOCK.state, PROJECT_HEADINGS.state) +
    block(BLOCK.actions, PROJECT_HEADINGS.actions) +
    block(BLOCK.decisions, PROJECT_HEADINGS.decisions) +
    block(BLOCK.meetings, PROJECT_HEADINGS.meetings) +
    block(BLOCK.stateHistory, PROJECT_HEADINGS.stateHistory) +
    `## ${PROJECT_HEADINGS.glossary}\n\n${GLOSSARY_TEMPLATE_LINE}\n\n` +
    `## ${PROJECT_HEADINGS.memo}\n\n`
  );
}

// ------------------------------------------------------------------ line grammars

/** Single-line, whitespace-collapsed text for log lines. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const DECISION_RE = /^- (\d{4}-\d{2}-\d{2}) (.+) \(\[\[([^\]]+)\]\](?:, 추가 분석 ([A-Za-z0-9-]+))?\)$/;

export function renderDecisionLine(e: DecisionLogEntry): string {
  const prov = e.analysisId ? `${wikilink(e.sourceNote)}, 추가 분석 ${e.analysisId}` : wikilink(e.sourceNote);
  return `- ${e.date} ${escapePayload(oneLine(e.text))} (${prov})`;
}

export function parseDecisionLine(line: string): DecisionLogEntry | null {
  const m = DECISION_RE.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  return { date: m[1], text: unescapePayload(m[2]), sourceNote: m[3], analysisId: m[4] ?? null };
}

const MEETING_LINE_RE = /^- (\d{4}-\d{2}-\d{2}) \[\[([^\]]+)\]\]$/;

export function renderMeetingLinkLine(m: MeetingLink): string {
  return `- ${m.date} ${wikilink(m.name)}`;
}

export function parseMeetingLinkLine(line: string): MeetingLink | null {
  const m = MEETING_LINE_RE.exec(line.replace(/\r$/, ''));
  return m ? { date: m[1], name: m[2] } : null;
}

// ------------------------------------------------------------------ state block

export interface StateBlockContent {
  text: string;
  source: string | null;
  at: string | null;
}

/** Parses the content of the `state` block: optional meta line, then the escaped state text. */
export function parseStateBlock(content: string): StateBlockContent {
  if (content.trim() === '') return { text: '', source: null, at: null };
  const lines = content.split(/\r?\n/);
  const meta = parseMetaLine(lines[0]);
  if (meta !== null && typeof meta === 'object') {
    const m = meta as { source?: unknown; at?: unknown };
    return {
      text: unescapePayload(lines.slice(1).join('\n')).trim(),
      source: typeof m.source === 'string' ? m.source : null,
      at: typeof m.at === 'string' ? m.at : null,
    };
  }
  return { text: unescapePayload(content).trim(), source: null, at: null };
}

// ------------------------------------------------------------------ glossary

export function extractGlossary(text: string): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trimEnd() === `## ${PROJECT_HEADINGS.glossary}`);
  if (start < 0) return '';
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2} /.test(lines[i])) break;
    out.push(lines[i]);
  }
  // The template placeholder row is never a term, even when the user added real terms below it.
  return out
    .filter((l) => l.trim() !== GLOSSARY_TEMPLATE_LINE)
    .join('\n')
    .trim();
}

// ------------------------------------------------------------------ parse

function nonEmptyLines(content: string): string[] {
  return content.split(/\r?\n/).filter((l) => l.trim() !== '');
}

export function parseProjectNote(project: string, path: string, text: string): ProjectContext {
  const fm = parseFrontmatter(text);
  const updatedRaw = fm.data['updated'];
  const lastRaw = fm.data['last_meeting'];
  const lastMeeting = typeof lastRaw === 'string' && lastRaw.trim() !== '' && lastRaw !== 'null' ? unwikilink(lastRaw) : null;

  const stateBlock = findBlock(text, BLOCK.state, path);
  const state = parseStateBlock(stateBlock ? stateBlock.content : '');

  const historyBlock = findBlock(text, BLOCK.stateHistory, path);
  const stateHistory: StateHistoryEntry[] = [];
  if (historyBlock) {
    for (const e of parseEntries(historyBlock.content, 0).entries) {
      stateHistory.push({
        id: e.meta.id,
        replacedAt: typeof e.meta['replacedAt'] === 'string' ? (e.meta['replacedAt'] as string) : '',
        source: typeof e.meta['source'] === 'string' ? (e.meta['source'] as string) : null,
        text: e.body,
      });
    }
  }

  const decisionsBlock = findBlock(text, BLOCK.decisions, path);
  const decisions: DecisionLogEntry[] = [];
  if (decisionsBlock) {
    for (const line of nonEmptyLines(decisionsBlock.content)) {
      const d = parseDecisionLine(line);
      if (d) decisions.push(d);
    }
  }

  const actionsBlock = findBlock(text, BLOCK.actions, path);
  const actions: ActionItem[] = [];
  if (actionsBlock) {
    for (const l of parseActionList(actionsBlock.content)) if (l.kind === 'item') actions.push(l.item);
  }

  const meetingsBlock = findBlock(text, BLOCK.meetings, path);
  const meetings: MeetingLink[] = [];
  if (meetingsBlock) {
    for (const line of nonEmptyLines(meetingsBlock.content)) {
      const m = parseMeetingLinkLine(line);
      if (m) meetings.push(m);
    }
  }

  return {
    project,
    path,
    updated: typeof updatedRaw === 'string' && updatedRaw !== '' ? (updatedRaw as IsoDate) : null,
    lastMeeting,
    state: state.text,
    stateSource: state.source,
    stateHistory,
    decisions,
    actions,
    glossary: extractGlossary(text),
    meetings,
  };
}
