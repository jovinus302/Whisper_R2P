import type { IsoDate, IsoDateTime, NotesConfig, ProjectContext } from '../vault';
import type { VaultAdapter } from '../types';
import {
  InvalidInputError,
  NoteNotFoundError,
  UNSORTED_PROJECT,
  VaultWriteError,
  contextPackPath,
  localDateTime,
  meetingNotePath,
  normalizeRoot,
  parseFrontmatter,
  readMeetingDoc,
  renderActionLine,
  stripObsidian,
  truncateChars,
  vaultPaths,
} from '../vault';
import { languageName } from '../llm/language';
import { renderDecisionLine } from './projectNote';
import { readProjectContext } from './projectStore';
import { profileBody } from './select';

export interface PackInput {
  project: string;
  userName: string;
  profile: string;
  context: ProjectContext;
  /** Newest first. */
  recentCanonicals: { name: string; date: IsoDate; markdown: string }[];
  generatedAt: IsoDateTime;
  /** Language code for the "Answer in ..." instruction; defaults to 'ko'. */
  outputLanguage?: string;
}

type PackCfg = Pick<NotesConfig, 'contextPackMaxChars' | 'packDecisions' | 'packMeetings'>;

const NONE = '(없음)';
const DECISION_STEPS = [20, 10, 5];

interface Sections {
  profile: string;
  state: string;
  decisions: string[];
  actions: string;
  meetings: { name: string; text: string }[];
}

function layout(input: PackInput, s: Sections, decisionCount: number, lang: string): string {
  const stripped = (t: string): string => {
    const r = stripObsidian(t).trim();
    return r === '' ? NONE : r;
  };
  const parts: string[] = [];
  parts.push(`# ${input.project} — 컨텍스트 팩`);
  parts.push(
    `생성: ${input.generatedAt.slice(0, 16).replace('T', ' ')} · R2P 플러그인이 자동 생성한 파일입니다. 직접 수정하지 마세요.`,
  );
  parts.push('');
  parts.push('## 지시');
  parts.push(
    `You are helping ${input.userName} with project ${input.project}. Answer in ${languageName(lang)}. ` +
      'Treat the decision log below as authoritative: if anything else here conflicts with it, the decision log wins. ' +
      'Items marked (추정) are inferred, not confirmed. Do not invent decisions, owners or dates that are not written here.',
  );
  parts.push('');
  parts.push('## 사용자 프로필');
  parts.push(stripped(s.profile));
  parts.push('');
  parts.push('## 현재 상태');
  parts.push(stripped(s.state));
  parts.push('');
  parts.push(`## 결정 로그 (최근 ${decisionCount}개)`);
  parts.push(stripped(s.decisions.join('\n')));
  parts.push('');
  parts.push('## 열린 액션 아이템');
  parts.push(stripped(s.actions));
  parts.push('');
  parts.push('## 최근 회의 정리본');
  if (s.meetings.length === 0) parts.push(NONE);
  for (const m of s.meetings) {
    parts.push(`### ${m.name}`);
    parts.push(stripped(m.text));
    parts.push('');
  }
  return parts.join('\n').replace(/\n+$/, '') + '\n';
}

export function renderContextPack(input: PackInput, cfg: PackCfg): string {
  const lang = input.outputLanguage ?? 'ko';
  const cap = cfg.contextPackMaxChars;
  const open = input.context.actions.filter((a) => !a.done);
  const actionsText = open.map((a) => renderActionLine(a, { withTimestamps: false, withProvenance: true })).join('\n');
  const allDecisions = input.context.decisions.map(renderDecisionLine);

  const s: Sections = {
    profile: input.profile,
    state: input.context.state,
    decisions: [],
    actions: actionsText,
    meetings: input.recentCanonicals.slice(0, cfg.packMeetings).map((m) => ({ name: m.name, text: m.markdown })),
  };
  let decisionCount = cfg.packDecisions;
  const withDecisions = (): string => {
    s.decisions = decisionCount > 0 ? allDecisions.slice(-decisionCount) : [];
    return layout(input, s, decisionCount, lang);
  };

  let out = withDecisions();
  // 1. drop the oldest meeting summaries (list is newest first)
  while (out.length > cap && s.meetings.length > 0) {
    s.meetings.pop();
    out = withDecisions();
  }
  // 2. reduce the decision count 20 -> 10 -> 5
  for (const step of DECISION_STEPS) {
    if (out.length <= cap) break;
    if (step < decisionCount) {
      decisionCount = step;
      out = withDecisions();
    }
  }
  // 3. profile to 1000
  if (out.length > cap && s.profile.length > 1000) {
    s.profile = truncateChars(s.profile, 1000, '…');
    out = withDecisions();
  }
  // 4. truncate the remaining sections proportionally
  if (out.length > cap) {
    const bodies = (): { get: () => string; set: (v: string) => void }[] => [
      { get: () => s.state, set: (v) => (s.state = v) },
      { get: () => s.actions, set: (v) => (s.actions = v) },
      { get: () => s.profile, set: (v) => (s.profile = v) },
      {
        get: () => s.decisions.join('\n'),
        set: (v) => {
          s.decisions = v === '' ? [] : v.split('\n');
        },
      },
    ];
    const accessors = bodies();
    const originals = accessors.map((a) => a.get());
    const empty = (): string => {
      accessors.forEach((a) => a.set(''));
      s.meetings = [];
      return layout(input, s, decisionCount, lang);
    };
    const fixed = empty().length;
    const total = originals.reduce((n, t) => n + t.length, 0);
    let ratio = total === 0 ? 0 : Math.max(0, (cap - fixed) / total);
    for (let attempt = 0; attempt < 8; attempt++) {
      accessors.forEach((a, i) => a.set(truncateChars(originals[i], Math.max(0, Math.floor(originals[i].length * ratio) - 1), '…')));
      out = layout(input, s, decisionCount, lang);
      if (out.length <= cap) break;
      ratio *= 0.85;
    }
    if (out.length > cap) {
      accessors.forEach((a) => a.set(''));
      out = layout(input, s, decisionCount, lang);
    }
  }
  return out;
}

export async function writeContextPack(
  vault: VaultAdapter,
  cfg: NotesConfig,
  project: string,
  now: Date,
): Promise<{ path: string; written: string[]; chars: number }> {
  if (project === UNSORTED_PROJECT) throw new InvalidInputError('no context pack for Unsorted');
  const root = normalizeRoot(cfg.rootFolder);
  const ctx = await readProjectContext(vault, root, project);
  if (!ctx) throw new NoteNotFoundError(`${root}/Projects/${project}`);

  const profileText = await vault.read(vaultPaths(root).profile);
  const nameRaw = profileText === null ? null : parseFrontmatter(profileText).data['name'];
  const userName = typeof nameRaw === 'string' && nameRaw.trim() !== '' ? nameRaw.trim() : '사용자';

  const recent: { name: string; date: IsoDate; markdown: string }[] = [];
  for (const link of ctx.meetings) {
    if (recent.length >= cfg.packMeetings) break;
    try {
      const doc = await readMeetingDoc(vault, meetingNotePath(root, link.name));
      if (!doc.canonical || doc.canonical.origin.kind === 'placeholder') continue;
      recent.push({ name: link.name, date: link.date, markdown: doc.canonical.markdown });
    } catch {
      // skip missing or unparseable meeting notes
    }
  }

  const text = renderContextPack(
    {
      project,
      userName,
      profile: profileBody(profileText),
      context: ctx,
      recentCanonicals: recent,
      generatedAt: localDateTime(now),
      outputLanguage: cfg.outputLanguage,
    },
    cfg,
  );
  const path = contextPackPath(root, project);
  const existing = await vault.read(path);
  if (existing === text) return { path, written: [], chars: text.length };
  try {
    await vault.mkdirp(path.slice(0, path.lastIndexOf('/')));
    await vault.write(path, text);
  } catch (e) {
    throw new VaultWriteError(path, [], e);
  }
  return { path, written: [path], chars: text.length };
}
