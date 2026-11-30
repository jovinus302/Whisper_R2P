import type { ActionItem, ContextMeetingExcerpt, NotesConfig, SelectedContext } from '../vault';
import type { VaultAdapter } from '../types';
import {
  PROFILE_TEMPLATE_MD,
  UNSORTED_PROJECT,
  extractSections,
  listPeople,
  meetingNotePath,
  normalizeRoot,
  normalizeText,
  parseFrontmatter,
  readMeetingDoc,
  truncateChars,
  vaultPaths,
} from '../vault';
import { renderContextForPrompt } from '../llm/promptContext';
import { listProjects, readProjectContext } from './projectStore';

const STATE_CAP = 3000;
const GLOSSARY_CAP = 4000;
const PROFILE_CAP = 4000;
const EXCERPT_CAP = 6000;
const MARKDOWN_EXCERPT_CHARS = 3000;
const MAX_OPEN_ACTIONS_WHEN_TRIMMING = 15;
const EXCERPT_SECTIONS = ['요약', '해석 주의', '결정사항'];

/** Profile body without frontmatter; empty when it still only contains the template text. */
export function profileBody(text: string | null): string {
  if (text === null) return '';
  const body = normalizeText(parseFrontmatter(text).body).trim();
  if (body === '') return '';
  const templateLines = new Set(
    normalizeText(parseFrontmatter(PROFILE_TEMPLATE_MD).body)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== ''),
  );
  const hasContent = body.split('\n').some((raw) => {
    const l = raw.trim();
    return l !== '' && !/^#{1,6}\s/.test(l) && !templateLines.has(l);
  });
  return hasContent ? body : '';
}

export interface SelectContextOptions {
  /** Meeting note name left out of the recent meetings and open actions (the meeting being reprocessed). */
  excludeMeeting?: string;
}

export async function selectContext(
  vault: VaultAdapter,
  cfg: NotesConfig,
  project: string,
  opts: SelectContextOptions = {},
): Promise<SelectedContext> {
  const root = normalizeRoot(cfg.rootFolder);
  const profile = truncateChars(profileBody(await vault.read(vaultPaths(root).profile)), PROFILE_CAP);
  const people = await listPeople(vault, root);
  const projects = await listProjects(vault, root);
  const isUnsorted = project === UNSORTED_PROJECT;

  let state = '';
  let glossary = '';
  let openActions: ActionItem[] = [];
  const recentMeetings: ContextMeetingExcerpt[] = [];

  if (!isUnsorted) {
    const ctx = await readProjectContext(vault, root, project);
    if (ctx) {
      state = truncateChars(ctx.state, STATE_CAP);
      glossary = truncateChars(ctx.glossary, GLOSSARY_CAP);
      openActions = ctx.actions.filter((a) => !a.done && (opts.excludeMeeting === undefined || a.sourceNote !== opts.excludeMeeting));
      for (const link of ctx.meetings) {
        if (opts.excludeMeeting !== undefined && link.name === opts.excludeMeeting) continue;
        if (recentMeetings.length >= cfg.recentMeetings) break;
        try {
          const doc = await readMeetingDoc(vault, meetingNotePath(root, link.name));
          const c = doc.canonical;
          if (!c || c.origin.kind === 'placeholder') continue;
          let text = '';
          if (c.format === 'structured') text = extractSections(c.markdown, EXCERPT_SECTIONS).trim();
          if (text === '') text = c.markdown.slice(0, MARKDOWN_EXCERPT_CHARS);
          recentMeetings.push({
            name: link.name,
            date: link.date,
            text: truncateChars(text, EXCERPT_CAP),
          });
        } catch {
          // missing, moved or unparseable meeting notes are skipped silently
        }
      }
    }
  }

  const raw: SelectedContext = {
    project,
    isUnsorted,
    profile,
    state,
    openActions,
    glossary,
    recentMeetings,
    people,
    projects,
    trimmed: [],
    chars: 0,
  };
  return fitContextToBudget(raw, cfg.maxPromptChars);
}

/** Pure. Trims the context step by step until it fits; the transcript is never part of this budget. */
export function fitContextToBudget(ctx: SelectedContext, budget: number): SelectedContext {
  const c: SelectedContext = { ...ctx, recentMeetings: [...ctx.recentMeetings], trimmed: [...ctx.trimmed] };
  const size = (): number => renderContextForPrompt(c).length;

  // 1. drop the oldest recent meetings (list is newest first)
  while (size() > budget && c.recentMeetings.length > 0) {
    const dropped = c.recentMeetings.pop();
    c.trimmed.push(`예산 초과로 가장 오래된 최근 회의 제외: ${dropped ? dropped.name : ''}`);
  }
  // 2. profile -> 1500
  if (size() > budget && c.profile.length > 1500) {
    c.profile = truncateChars(c.profile, 1500);
    c.trimmed.push('예산 초과로 프로필을 1500자로 축약');
  }
  // 3. glossary -> 1500
  if (size() > budget && c.glossary.length > 1500) {
    c.glossary = truncateChars(c.glossary, 1500);
    c.trimmed.push('예산 초과로 용어집을 1500자로 축약');
  }
  // 4. keep only the 15 most recent open actions
  if (size() > budget && c.openActions.length > MAX_OPEN_ACTIONS_WHEN_TRIMMING) {
    const decorated = c.openActions.map((a, idx) => ({
      a,
      idx,
      date: /^\d{4}-\d{2}-\d{2}/.exec(a.sourceNote ?? '')?.[0] ?? '',
    }));
    const keep = [...decorated]
      .sort((x, y) => y.date.localeCompare(x.date) || y.idx - x.idx)
      .slice(0, MAX_OPEN_ACTIONS_WHEN_TRIMMING)
      .sort((x, y) => x.idx - y.idx)
      .map((x) => x.a);
    c.trimmed.push(`예산 초과로 열린 액션을 최근 ${MAX_OPEN_ACTIONS_WHEN_TRIMMING}개만 포함 (전체 ${c.openActions.length}개)`);
    c.openActions = keep;
  }
  // 5. drop profile, then glossary
  if (size() > budget && c.profile !== '') {
    c.profile = '';
    c.trimmed.push('예산 초과로 프로필 제외');
  }
  if (size() > budget && c.glossary !== '') {
    c.glossary = '';
    c.trimmed.push('예산 초과로 용어집 제외');
  }
  // 6. truncate the state
  const total = size();
  if (total > budget && c.state !== '') {
    const room = Math.max(0, budget - (total - c.state.length));
    c.state = truncateChars(c.state, room, '');
    c.trimmed.push('예산 초과로 현재 상태를 축약');
  }
  c.chars = size();
  return c;
}
