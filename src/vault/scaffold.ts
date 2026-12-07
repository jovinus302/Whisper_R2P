/**
 * Vault scaffolding: the ONLY writer of CLAUDE.md, AGENTS.md, Profile.md and .gitignore.
 * Create-or-merge: existing user files are never overwritten or reordered.
 */
import type { VaultAdapter } from '../types';
import type { ScaffoldResult } from './model';
import { joinPath, normalizeRoot, vaultPaths } from './paths';

export const AI_GUIDE_MD = `# R2P 노트 보관함 안내 (AI 에이전트용)

이 폴더는 R2P 플러그인이 회의 녹음을 전사·정리해 쌓아 둔 노트 보관함입니다.

## 읽는 순서
1. \`00 Context/Index.md\` 를 먼저 읽습니다. 프로젝트 목록과 최근 회의가 있습니다.
2. 관련 프로젝트의 \`Projects/<프로젝트>/<프로젝트>.md\` 를 읽습니다. 현재 상태, 열린 액션 아이템, 결정 로그가 있습니다.
3. 필요하면 \`Meetings/\` 의 회의 노트를 읽습니다. 기준 정리본은 \`canonical\` 블록에 있습니다.

## 지켜야 할 규칙
- \`<!-- r2p:… -->\` 로 표시된 관리 블록 안쪽은 절대 직접 수정하지 마세요. 플러그인이 다시 쓰는 영역입니다.
- \`Transcripts/\` 의 전사 노트는 원본이며 수정할 수 없는 자료로 취급합니다.
- 회의의 기준 정리본은 회의 노트의 \`canonical\` 블록입니다. 다른 관점의 해석은 \`추가 분석\` 섹션에 있습니다.
- 파일 이름을 바꾸거나 파일을 옮기지 마세요. 노트 사이의 연결이 깨집니다.
- 결정 로그는 다른 내용과 충돌할 때 가장 우선합니다. \`(추정)\` 표시는 확정이 아닌 추정입니다.

## 리뷰 인텔리전스 (\`Intelligence/\`)
- \`Intelligence/Review Signals/<회의> (리뷰 신호).md\`: 회의마다 리뷰어가 짚은 우려·질문·방향·평가 기준을 뽑은 노트입니다. 아래 노트들의 원천 자료입니다.
- \`Intelligence/Criteria/리뷰 평가 기준.md\`: 쌓인 평가 기준과 각 기준이 몇 번, 어느 회의에서, 어느 리뷰어에게서 나왔는지. 리뷰 신호 노트에서 다시 만들어집니다.
- \`Intelligence/Reviewers/<이름> (리뷰어).md\`: 리뷰어별로 자주 짚는 기준. 역시 다시 만들어집니다.
- \`Intelligence/Project Insights/<프로젝트> - 리뷰 레이더.md\`: 다른 프로젝트의 리뷰가 이 프로젝트에 주는 시사점, 권장 대응, 예상 질문.
- \`Intelligence/Pre-Reviews/\`: 리뷰 전에 만든 사전 리뷰와, 실제 리뷰와 비교한 결과.
- \`Intelligence/리뷰 레이더 - 내 프로젝트.md\`: 내가 맡은 프로젝트 목록(frontmatter \`projects\`). 모든 기기가 이 노트를 함께 씁니다.
- 리뷰를 준비할 때는 해당 프로젝트의 리뷰 레이더, 최근 사전 리뷰, \`리뷰 평가 기준.md\` 를 함께 읽으세요. 이 노트들의 관리 블록도 직접 수정하지 마세요.

## 메모나 결정을 추가하려면
\`Inbox/\` 폴더에 새 파일을 만들고, 프론트매터에 \`project: <프로젝트 이름>\` 을 적어 주세요. 기존 노트를 수정하지 마세요.

## Obsidian Tasks 사용 시
액션 아이템은 회의 노트와 프로젝트 노트에 모두 나타날 수 있습니다. 중복을 피하려면 쿼리에 \`path includes Projects/\` 필터를 추가하세요.
`;

/** The guide as written by versions before Review Intelligence; an untouched copy is upgraded in place. */
export const AI_GUIDE_MD_V1 = `# R2P 노트 보관함 안내 (AI 에이전트용)

이 폴더는 R2P 플러그인이 회의 녹음을 전사·정리해 쌓아 둔 노트 보관함입니다.

## 읽는 순서
1. \`00 Context/Index.md\` 를 먼저 읽습니다. 프로젝트 목록과 최근 회의가 있습니다.
2. 관련 프로젝트의 \`Projects/<프로젝트>/<프로젝트>.md\` 를 읽습니다. 현재 상태, 열린 액션 아이템, 결정 로그가 있습니다.
3. 필요하면 \`Meetings/\` 의 회의 노트를 읽습니다. 기준 정리본은 \`canonical\` 블록에 있습니다.

## 지켜야 할 규칙
- \`<!-- r2p:… -->\` 로 표시된 관리 블록 안쪽은 절대 직접 수정하지 마세요. 플러그인이 다시 쓰는 영역입니다.
- \`Transcripts/\` 의 전사 노트는 원본이며 수정할 수 없는 자료로 취급합니다.
- 회의의 기준 정리본은 회의 노트의 \`canonical\` 블록입니다. 다른 관점의 해석은 \`추가 분석\` 섹션에 있습니다.
- 파일 이름을 바꾸거나 파일을 옮기지 마세요. 노트 사이의 연결이 깨집니다.
- 결정 로그는 다른 내용과 충돌할 때 가장 우선합니다. \`(추정)\` 표시는 확정이 아닌 추정입니다.

## 메모나 결정을 추가하려면
\`Inbox/\` 폴더에 새 파일을 만들고, 프론트매터에 \`project: <프로젝트 이름>\` 을 적어 주세요. 기존 노트를 수정하지 마세요.

## Obsidian Tasks 사용 시
액션 아이템은 회의 노트와 프로젝트 노트에 모두 나타날 수 있습니다. 중복을 피하려면 쿼리에 \`path includes Projects/\` 필터를 추가하세요.
`;

export const PROFILE_HINT_LINES: readonly string[] = [
  '(내 역할을 한두 줄로 적어 주세요)',
  '(함께 일하는 팀과 팀원을 적어 주세요)',
  '(자주 쓰는 약어나 용어를 적어 주세요)',
  '(원하는 요약 스타일이나 어조를 적어 주세요)',
];

export const PROFILE_TEMPLATE_MD = `---
type: profile
name:
---
# 프로필

## 역할

${PROFILE_HINT_LINES[0]}

## 팀

${PROFILE_HINT_LINES[1]}

## 자주 쓰는 용어

${PROFILE_HINT_LINES[2]}

## 선호하는 출력 스타일

${PROFILE_HINT_LINES[3]}
`;

export const GITIGNORE_LINES: readonly string[] = [
  '.obsidian/plugins/r2p-meeting-notes/data.json',
  '.obsidian/plugins/r2p-meeting-notes/jobs/',
  '.obsidian/plugins/r2p-meeting-notes/audio-cache/',
  '.obsidian/workspace*.json',
  '.trash/',
  '*.m4a',
  '*.mp3',
  '*.wav',
  '*.aac',
  '*.ogg',
  '*.flac',
  '*.webm',
];

const GITIGNORE_COMMENT = '# R2P';

/** Returns the new .gitignore text, or null when nothing needs to change. */
export function mergeGitignore(existing: string | null): string | null {
  if (existing === null || existing.trim() === '') {
    return `${GITIGNORE_COMMENT}\n${GITIGNORE_LINES.join('\n')}\n`;
  }
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !present.has(l));
  if (missing.length === 0) return null;
  let out = existing.endsWith('\n') ? existing : existing + eol;
  if (!present.has(GITIGNORE_COMMENT)) out += GITIGNORE_COMMENT + eol;
  out += missing.join(eol) + eol;
  return out;
}

/** Obsidian's vault.create / createFolder throw "File already exists." / "Folder already exists." when the target is there. */
function isAlreadyExists(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /already exists/i.test(msg);
}

/**
 * Runs a scaffold write; "already exists" is a normal outcome, not a failure. Obsidian does not index dotfiles
 * (.gitignore) and its cache can lag behind the disk, so `exists`/`read` may say "absent" for a file that is there.
 * Returns true if written, false if it already existed.
 */
async function tryWrite(vault: VaultAdapter, path: string, content: string): Promise<boolean> {
  try {
    await vault.write(path, content);
    return true;
  } catch (e) {
    if (isAlreadyExists(e)) return false;
    throw e;
  }
}

export async function scaffoldVault(vault: VaultAdapter, root: string, now: Date): Promise<ScaffoldResult> {
  void now;
  const r = normalizeRoot(root);
  const p = vaultPaths(r);
  const result: ScaffoldResult = { written: [], skipped: [] };

  const folders = [r, joinPath(r, '00 Context'), p.meetingsDir, p.transcriptsDir, p.projectsDir, p.peopleDir, p.inbox, p.intelligenceDir];
  for (const f of folders) {
    if (f === '') continue;
    try {
      await vault.mkdirp(f);
    } catch (e) {
      if (!isAlreadyExists(e)) throw e;
    }
  }

  const createOnly: Array<[string, string]> = [
    [p.claudeMd, AI_GUIDE_MD],
    [p.agentsMd, AI_GUIDE_MD],
    [p.profile, PROFILE_TEMPLATE_MD],
  ];
  for (const [path, content] of createOnly) {
    if ((await vault.exists(path)) || !(await tryWrite(vault, path, content))) result.skipped.push(path);
    else result.written.push(path);
  }

  const merged = mergeGitignore(await vault.read(p.gitignore));
  if (merged === null || !(await tryWrite(vault, p.gitignore, merged))) {
    result.skipped.push(p.gitignore);
  } else {
    result.written.push(p.gitignore);
  }
  return result;
}

const PREVIOUS_GUIDES: readonly string[] = [AI_GUIDE_MD_V1];

/**
 * Brings CLAUDE.md / AGENTS.md of an already scaffolded vault up to the current guide, but only when the file still
 * holds exactly an earlier version written by the plugin (line endings ignored). Edited or missing files are left alone.
 */
export async function upgradeAiGuides(vault: VaultAdapter, root: string): Promise<string[]> {
  const p = vaultPaths(normalizeRoot(root));
  const written: string[] = [];
  for (const path of [p.claudeMd, p.agentsMd]) {
    let text: string | null = null;
    try {
      text = await vault.read(path);
    } catch {
      continue;
    }
    if (text === null) continue;
    const norm = text.replace(/\r\n?/g, '\n');
    if (norm === AI_GUIDE_MD || !PREVIOUS_GUIDES.includes(norm)) continue;
    await vault.write(path, AI_GUIDE_MD);
    written.push(path);
  }
  return written;
}
