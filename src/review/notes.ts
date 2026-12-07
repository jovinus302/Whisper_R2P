/**
 * Pure text codecs of the Review Intelligence notes. Every note is frontmatter + H1 + a short intro + managed
 * block(s); the machine-readable data lives in entry/meta JSON markers inside the blocks, the callouts are for people.
 * Text outside the blocks is never re-rendered once a note exists.
 */
import {
  escapePayload,
  findBlock,
  formatHms,
  metaLine,
  parseEntries,
  parseFrontmatter,
  parseMetaLine,
  patchFrontmatter,
  renderEntry,
  renderFrontmatter,
  replaceBlock,
  unwikilink,
  wikilink,
  signalNoteName,
  reviewerNoteName,
  CRITERIA_NOTE_NAME,
  type YamlValue,
} from '../vault';
import {
  IMPORTANCES,
  IMPORTANCE_LABELS,
  KIND_LABELS,
  RATINGS,
  RATING_LABELS,
  ROLE_LABELS,
  SCOPE_LABELS,
  SIGNAL_KINDS,
  SIGNAL_SCOPES,
  SPEAKER_ROLES,
  LIMITS,
  clip,
  cleanCriterionName,
  isNamedSpeaker,
  isUnsortedProject,
  linkAlias,
  safeLine,
  projectLabel,
  type CriterionDef,
  type Importance,
  type Insight,
  type InsightEntry,
  type OutcomeMatch,
  type ParsedPreReview,
  type ParsedSignalNote,
  type PreReviewAssessment,
  type PreReviewData,
  type PreReviewOutcome,
  type PreReviewQuestion,
  type PreReviewRisk,
  type ReviewSignal,
  type SignalKind,
  type SignalNoteData,
} from './model';

export const REVIEW_BLOCK = {
  signals: 'review-signals',
  criteria: 'review-criteria',
  reviewer: 'reviewer-profile',
  insights: 'review-insights',
  preReview: 'pre-review',
  outcome: 'review-outcome',
} as const;

export const NOTE_TYPE = {
  signals: 'review-signals',
  criteria: 'review-criteria',
  reviewer: 'reviewer-profile',
  insights: 'review-radar',
  preReview: 'pre-review',
} as const;


// ---------------------------------------------------------------- small coercions

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);
const strOr = (v: unknown, d: string): string => str(v) ?? d;
const pick = <T extends string>(v: unknown, allowed: readonly T[], d: T): T =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : d;
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function fmString(data: Record<string, YamlValue>, key: string): string | null {
  const v = data[key];
  if (v === null || v === undefined || Array.isArray(v)) return null;
  return String(v);
}

function projectValue(project: string): string {
  return isUnsortedProject(project) ? project : wikilink(project);
}

/** `[[리뷰 평가 기준#name|name]]`. */
export function criterionLink(name: string): string {
  const n = cleanCriterionName(name);
  return `[[${CRITERIA_NOTE_NAME}#${n}|${n}]]`;
}

function noteLink(name: string, alias?: string): string {
  const a = alias === undefined ? '' : linkAlias(alias);
  return a !== '' && a !== name ? `[[${name}|${a}]]` : wikilink(name);
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- signals

const KIND_CALLOUT: Record<SignalKind, string> = {
  concern: 'warning',
  question: 'question',
  direction: 'tip',
  criterion: 'abstract',
  praise: 'success',
};

export function speakerDisplay(s: Pick<ReviewSignal, 'speaker' | 'role'>): string {
  if (s.speaker === null) return `화자 미상 (${ROLE_LABELS[s.role]})`;
  if (s.role === 'reviewer' && isNamedSpeaker(s.speaker)) return `${noteLink(reviewerNoteName(s.speaker), s.speaker)} (${ROLE_LABELS[s.role]})`;
  return `${oneLine(s.speaker)} (${ROLE_LABELS[s.role]})`;
}

export function renderSignalEntry(s: ReviewSignal): string {
  // the header line is not quoted/escaped by renderEntry: one line, no marker lookalike
  const header = safeLine(`> [!${KIND_CALLOUT[s.kind]}] ${KIND_LABELS[s.kind]} · ${speakerDisplay(s)} · 기준 ${criterionLink(s.criterion)} · ${SCOPE_LABELS[s.scope]}`);
  let body = oneLine(s.statement);
  if (s.quote !== null) {
    const ts = s.timestamp !== null ? ` (${formatHms(s.timestamp)})` : '';
    body += `\n\n“${oneLine(s.quote)}”${ts}${s.verified ? '' : ' · 원문에서 확인하지 못한 인용'}`;
  }
  const meta = {
    id: s.id,
    speaker: s.speaker,
    role: s.role,
    kind: s.kind,
    statement: s.statement,
    criterion: s.criterion,
    scope: s.scope,
    quote: s.quote,
    ts: s.timestamp,
    verified: s.verified,
  };
  return renderEntry(meta, header, [], body);
}

export function coerceSignal(meta: Record<string, unknown>): ReviewSignal | null {
  // hand-edited JSON may hold anything: every string becomes one line (it is rendered into lines of other notes)
  const id = str(meta.id);
  const statement = clip(strOr(meta.statement, ''), LIMITS.statement);
  const criterion = cleanCriterionName(strOr(meta.criterion, ''));
  if (!id || !/^[A-Za-z0-9-]+$/.test(id) || !statement || !criterion) return null;
  const speaker = str(meta.speaker);
  const quote = str(meta.quote);
  const ts = typeof meta.ts === 'number' && Number.isFinite(meta.ts) && meta.ts >= 0 ? meta.ts : null;
  return {
    id,
    speaker: speaker === null || speaker.trim() === '' ? null : clip(speaker, LIMITS.speaker),
    role: pick(meta.role, SPEAKER_ROLES, 'unknown'),
    kind: pick(meta.kind, SIGNAL_KINDS, 'concern'),
    statement,
    criterion,
    scope: pick(meta.scope, SIGNAL_SCOPES, 'specific'),
    quote: quote === null || quote.trim() === '' ? null : clip(quote, LIMITS.quote),
    timestamp: ts,
    verified: meta.verified === true,
  };
}

export function renderSignalBlockContent(d: Pick<SignalNoteData, 'criteria' | 'signals'>): string {
  const parts = [metaLine({ v: 1, criteria: d.criteria })];
  for (const s of d.signals) parts.push(renderSignalEntry(s));
  return parts.join('\n\n');
}

function signalFrontmatter(d: SignalNoteData): Array<[string, YamlValue | undefined]> {
  return [
    ['type', NOTE_TYPE.signals],
    ['meeting', wikilink(d.meeting)],
    ['project', projectValue(d.project)],
    ['date', d.date],
    ['title', d.title],
    ['signals', d.signals.length],
    ['general', d.signals.filter((s) => s.scope === 'general').length],
    ['model', d.model],
    ['updated', d.updated],
    // written only when known; a null kind removes the key (see updateSignalNoteText)
    ['meeting_kind', typeof d.meetingKind === 'string' && d.meetingKind.trim() !== '' ? d.meetingKind.trim() : undefined],
  ];
}

export function renderSignalNote(d: SignalNoteData): string {
  return (
    renderFrontmatter(signalFrontmatter(d)) +
    `# 리뷰 신호: ${oneLine(d.title)}\n\n` +
    `회의 ${wikilink(d.meeting)} (${projectLabel(d.project)}, ${d.date})에서 뽑은 리뷰 신호입니다. ` +
    '관리 블록 안은 플러그인이 다시 씁니다. 회의를 다시 처리하면 새 결과로 바뀝니다.\n\n' +
    renderBlockText(REVIEW_BLOCK.signals, renderSignalBlockContent(d)) +
    '\n'
  );
}

/** Rewrites frontmatter keys and the signals block of an existing note; everything else is kept. */
export function updateSignalNoteText(text: string, d: SignalNoteData, path?: string): string {
  const clearKind = d.meetingKind === null || (typeof d.meetingKind === 'string' && d.meetingKind.trim() === '');
  const patched = patchFrontmatter(text, signalFrontmatter(d), clearKind ? ['meeting_kind'] : []);
  return replaceBlock(patched, REVIEW_BLOCK.signals, renderSignalBlockContent(d), { kind: 'append', heading: null }, path);
}

function renderBlockText(name: string, content: string): string {
  return `<!-- r2p:begin ${name} -->\n${content === '' ? '' : content + '\n'}<!-- r2p:end ${name} -->`;
}

/** Null when the text is not a review-signals note. Broken entries are skipped with a warning. */
export function parseSignalNote(path: string, text: string): ParsedSignalNote | null {
  const fm = parseFrontmatter(text);
  if (fm.data['type'] !== NOTE_TYPE.signals) return null;
  const meetingRaw = fmString(fm.data, 'meeting');
  if (!meetingRaw) return null;
  const meeting = unwikilink(meetingRaw);
  const projectRaw = fmString(fm.data, 'project');
  const warnings: string[] = [];
  const block = findBlock(text, REVIEW_BLOCK.signals, path);
  let criteria: CriterionDef[] = [];
  const signals: ReviewSignal[] = [];
  if (block) {
    const first = block.content.split('\n').find((l) => l.trim() !== '') ?? '';
    const meta = parseMetaLine(first);
    if (meta && typeof meta === 'object' && Array.isArray((meta as { criteria?: unknown }).criteria)) {
      for (const c of (meta as { criteria: unknown[] }).criteria) {
        if (!c || typeof c !== 'object') continue;
        const name = str((c as Record<string, unknown>).name);
        if (!name) continue;
        criteria.push({ name, definition: strOr((c as Record<string, unknown>).definition, '') });
      }
    }
    const parsed = parseEntries(block.content, 0);
    for (const e of parsed.entries) {
      const s = coerceSignal(e.meta);
      if (s) signals.push(s);
      else warnings.push(`${path}: 읽을 수 없는 신호를 건너뜀 (${e.meta.id})`);
    }
    if (parsed.broken.length > 0) warnings.push(`${path}: 깨진 신호 ${parsed.broken.length}개를 건너뜀`);
  } else {
    warnings.push(`${path}: 신호 블록이 없습니다`);
    criteria = [];
  }
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
  return {
    path,
    name,
    meeting,
    project: projectRaw ? unwikilink(projectRaw) : '',
    date: fmString(fm.data, 'date') ?? meeting.slice(0, 10),
    title: fmString(fm.data, 'title') ?? meeting,
    model: fmString(fm.data, 'model'),
    updated: fmString(fm.data, 'updated') ?? '',
    criteria,
    signals,
    meetingKind: (fmString(fm.data, 'meeting_kind') ?? '').trim() || null,
    warnings,
  };
}

// ---------------------------------------------------------------- generic generated note

/**
 * Creates the note (frontmatter, H1, intro, block) or, when it exists, replaces only the block and the given
 * frontmatter keys. Returns null when the block content and the keys are unchanged (nothing to write).
 */
export function upsertGeneratedNote(
  existing: string | null,
  o: {
    block: string;
    content: string;
    frontmatter: Array<[string, YamlValue | undefined]>;
    /** Keys that change on every rebuild (e.g. `updated`); they alone never cause a write. */
    volatileKeys?: string[];
    title: string;
    intro: string;
    path?: string;
  },
): string | null {
  if (existing === null) {
    return renderFrontmatter(o.frontmatter) + `# ${o.title}\n\n${o.intro}\n\n${renderBlockText(o.block, o.content)}\n`;
  }
  const volatile = new Set(o.volatileKeys ?? []);
  const old = findBlock(existing, o.block, o.path);
  const data = parseFrontmatter(existing).data;
  const keysSame = o.frontmatter.every(([k, v]) => {
    if (volatile.has(k) || v === undefined) return true;
    const cur = data[k];
    if (Array.isArray(v) || Array.isArray(cur)) return JSON.stringify(v) === JSON.stringify(cur);
    return cur === v || (cur !== null && cur !== undefined && v !== null && String(cur) === String(v));
  });
  if (old && old.content === o.content && keysSame) return null;
  const patched = patchFrontmatter(existing, o.frontmatter);
  return replaceBlock(patched, o.block, o.content, { kind: 'append', heading: null }, o.path);
}

// ---------------------------------------------------------------- insights

export function renderInsightEntry(e: InsightEntry): string {
  const header = safeLine(`> [!abstract] ${noteLink(e.source, e.sourceTitle)} · ${projectLabel(e.sourceProject)} · ${e.date}`);
  const lines: string[] = [];
  for (const i of e.insights) {
    if (lines.length > 0) lines.push('');
    lines.push(`**${IMPORTANCE_LABELS[i.importance]} · ${oneLine(i.title)}**`);
    lines.push(`- 다른 리뷰에서: ${oneLine(i.otherReview)} (${noteLink(e.signalNote, '신호')})`);
    lines.push(`- 내 프로젝트에 적용: ${oneLine(i.whyApplies)}`);
    lines.push(`- 권장 대응: ${oneLine(i.response)}`);
  }
  if (e.questions.length > 0) {
    lines.push('', '예상 질문');
    for (const q of e.questions) lines.push(`- ${oneLine(q)}`);
  }
  const meta = {
    id: e.id,
    source: e.source,
    sourceTitle: e.sourceTitle,
    sourceProject: e.sourceProject,
    date: e.date,
    signalNote: e.signalNote,
    insights: e.insights,
    questions: e.questions,
    model: e.model,
    at: e.at,
  };
  return renderEntry(meta, header, [], lines.join('\n'));
}

function coerceInsight(v: unknown): Insight | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const title = str(o.title);
  if (!title) return null;
  return {
    importance: pick<Importance>(o.importance, IMPORTANCES, 'medium'),
    title,
    signalIds: strList(o.signalIds),
    otherReview: strOr(o.otherReview, ''),
    whyApplies: strOr(o.whyApplies, ''),
    response: strOr(o.response, ''),
  };
}

export function coerceInsightEntry(meta: Record<string, unknown>): InsightEntry | null {
  const id = str(meta.id);
  const source = str(meta.source);
  if (!id || !source) return null;
  const insights = Array.isArray(meta.insights) ? meta.insights.map(coerceInsight).filter((x): x is Insight => x !== null) : [];
  return {
    id,
    source,
    sourceTitle: strOr(meta.sourceTitle, source),
    sourceProject: strOr(meta.sourceProject, ''),
    date: strOr(meta.date, source.slice(0, 10)),
    signalNote: strOr(meta.signalNote, signalNoteName(source)),
    insights,
    questions: strList(meta.questions),
    model: str(meta.model),
    at: strOr(meta.at, ''),
  };
}

/** Newest source meeting first (name order: names start with the date and time). */
export function sortInsightEntries(entries: InsightEntry[]): InsightEntry[] {
  return [...entries].sort((a, b) => (a.source < b.source ? 1 : a.source > b.source ? -1 : 0));
}

export function renderInsightBlockContent(entries: InsightEntry[]): string {
  return sortInsightEntries(entries).map(renderInsightEntry).join('\n\n');
}

export function parseInsightEntries(text: string, path?: string): InsightEntry[] {
  const block = findBlock(text, REVIEW_BLOCK.insights, path);
  if (!block) return [];
  return parseEntries(block.content, 0)
    .entries.map((e) => coerceInsightEntry(e.meta))
    .filter((x): x is InsightEntry => x !== null);
}

export function insightFrontmatter(project: string, count: number, updated: string): Array<[string, YamlValue | undefined]> {
  return [
    ['type', NOTE_TYPE.insights],
    ['project', wikilink(project)],
    ['entries', count],
    ['updated', updated],
  ];
}

export const INSIGHT_INTRO =
  '다른 프로젝트의 리뷰에서 나온 지적 중 이 프로젝트에 적용될 만한 것을 회의마다 모읍니다. 최신 회의가 위에 있습니다. ' +
  '관리 블록 안은 플러그인이 다시 씁니다.';

// ---------------------------------------------------------------- pre-reviews

function renderPreReviewMarkdown(d: PreReviewData): string {
  const out: string[] = [];
  if (d.overview.trim() !== '') out.push(oneLine(d.overview), '');
  out.push('## 기준별 평가');
  if (d.assessments.length === 0) out.push('- (평가할 기준이 없습니다)');
  for (const a of d.assessments) out.push(`- ${criterionLink(a.criterion)} — **${RATING_LABELS[a.rating]}**: ${oneLine(a.reason)}`);
  out.push('', '## 가장 큰 위험');
  if (d.risks.length === 0) out.push('- (없음)');
  for (const r of d.risks) out.push(`- (${r.id}) ${oneLine(r.text)}${r.criterion ? ` — ${criterionLink(r.criterion)}` : ''}`);
  out.push('', '## 예상 질문');
  if (d.questions.length === 0) out.push('- (없음)');
  for (const q of d.questions) {
    out.push(`- (${q.id}) ${oneLine(q.question)}${q.criterion ? ` — ${criterionLink(q.criterion)}` : ''}`);
    if (q.why.trim() !== '') out.push(`  - 이유: ${oneLine(q.why)}`);
  }
  out.push('', '## 준비할 것');
  if (d.preparation.length === 0) out.push('- (없음)');
  for (const p of d.preparation) out.push(`- [ ] ${oneLine(p)}`);
  return out.join('\n');
}

export function renderPreReviewBlockContent(d: PreReviewData): string {
  const meta = {
    v: 1,
    overview: d.overview,
    assessments: d.assessments,
    risks: d.risks,
    questions: d.questions,
    preparation: d.preparation,
    seen: d.seen ?? [],
  };
  // everything after the meta line is people's text: no line of it can be read as a marker
  return `${metaLine(meta)}\n${escapePayload(renderPreReviewMarkdown(d))}`;
}

export function renderPreReviewNote(d: PreReviewData, date: string): string {
  const fm = renderFrontmatter([
    ['type', NOTE_TYPE.preReview],
    ['project', wikilink(d.project)],
    ['created', d.created],
    ['model', d.model],
  ]);
  return (
    fm +
    `# 사전 리뷰: ${d.project} (${date})\n\n` +
    `${wikilink(d.project)}의 현재 상태와 쌓인 리뷰 기준으로 다음 리뷰를 미리 점검한 결과입니다. ` +
    '이 프로젝트의 리뷰 회의를 처리하면 실제 리뷰와 비교한 결과가 아래에 붙습니다.\n\n' +
    renderBlockText(REVIEW_BLOCK.preReview, renderPreReviewBlockContent(d)) +
    '\n'
  );
}

function coerceQuestion(v: unknown): PreReviewQuestion | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const id = str(o.id);
  const question = str(o.question);
  if (!id || !question) return null;
  return { id, question, criterion: str(o.criterion), why: strOr(o.why, '') };
}

function coerceRisk(v: unknown): PreReviewRisk | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const id = str(o.id);
  const text = str(o.text);
  if (!id || !text) return null;
  return { id, text, criterion: str(o.criterion) };
}

function coerceAssessment(v: unknown): PreReviewAssessment | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const criterion = str(o.criterion);
  if (!criterion) return null;
  return { criterion, rating: pick(o.rating, RATINGS, 'unknown'), reason: strOr(o.reason, '') };
}

function coerceMatch(v: unknown): OutcomeMatch | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const expectedId = str(o.expectedId);
  if (!expectedId) return null;
  return { expectedId, signalIds: strList(o.signalIds), note: strOr(o.note, '') };
}

function list<T>(v: unknown, f: (x: unknown) => T | null): T[] {
  return Array.isArray(v) ? v.map(f).filter((x): x is T => x !== null) : [];
}

/** Null when the text is not a pre-review note. */
export function parsePreReviewNote(path: string, text: string): ParsedPreReview | null {
  const fm = parseFrontmatter(text);
  if (fm.data['type'] !== NOTE_TYPE.preReview) return null;
  const projectRaw = fmString(fm.data, 'project');
  const created = fmString(fm.data, 'created');
  if (!projectRaw || !created) return null;
  let blockMeta: Record<string, unknown> = {};
  let outcome: PreReviewOutcome | null = null;
  try {
    const block = findBlock(text, REVIEW_BLOCK.preReview, path);
    const first = block ? (block.content.split('\n').find((l) => l.trim() !== '') ?? '') : '';
    const m = parseMetaLine(first);
    if (m && typeof m === 'object') blockMeta = m as Record<string, unknown>;
    const ob = findBlock(text, REVIEW_BLOCK.outcome, path);
    if (ob) {
      const line = ob.content.split('\n').find((l) => parseMetaLine(l) !== null);
      const om = line ? parseMetaLine(line) : null;
      if (om && typeof om === 'object') {
        const o = om as Record<string, unknown>;
        const meeting = str(o.meeting);
        if (meeting) {
          outcome = {
            meeting,
            meetingTitle: strOr(o.meetingTitle, meeting),
            signalNote: strOr(o.signalNote, signalNoteName(meeting)),
            at: strOr(o.at, ''),
            summary: strOr(o.summary, ''),
            matched: list(o.matched, coerceMatch),
            missed: strList(o.missed),
            unexpected: strList(o.unexpected),
          };
        }
      }
    }
  } catch {
    /* malformed blocks: read what the frontmatter says */
  }
  return {
    path,
    name: path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, ''),
    project: unwikilink(projectRaw),
    created,
    model: fmString(fm.data, 'model'),
    overview: strOr(blockMeta.overview, ''),
    assessments: list(blockMeta.assessments, coerceAssessment),
    risks: list(blockMeta.risks, coerceRisk),
    questions: list(blockMeta.questions, coerceQuestion),
    preparation: strList(blockMeta.preparation),
    seen: strList(blockMeta.seen),
    outcome,
  };
}

export function renderOutcomeBlockContent(o: PreReviewOutcome, pre: Pick<PreReviewData, 'questions' | 'risks'>, signals: ReviewSignal[]): string {
  const expected = new Map<string, string>();
  for (const q of pre.questions) expected.set(q.id, q.question);
  for (const r of pre.risks) expected.set(r.id, r.text);
  const byId = new Map(signals.map((s) => [s.id, s]));
  const sig = (id: string): string => {
    const s = byId.get(id);
    return s ? `${KIND_LABELS[s.kind]}: ${oneLine(s.statement)}` : id;
  };
  const out: string[] = [
    metaLine({
      meeting: o.meeting,
      meetingTitle: o.meetingTitle,
      signalNote: o.signalNote,
      at: o.at,
      summary: o.summary,
      matched: o.matched,
      missed: o.missed,
      unexpected: o.unexpected,
    }),
    '## 실제 리뷰와 비교',
    `${noteLink(o.meeting, o.meetingTitle)} · ${noteLink(o.signalNote, '리뷰 신호')} · ${o.at.slice(0, 10)}`,
  ];
  if (o.summary.trim() !== '') out.push('', oneLine(o.summary));
  out.push('', '### 예상대로 나온 것');
  if (o.matched.length === 0) out.push('- (없음)');
  for (const m of o.matched) {
    out.push(`- (${m.expectedId}) ${oneLine(expected.get(m.expectedId) ?? '')}`);
    for (const id of m.signalIds) out.push(`  - ${sig(id)}`);
    if (m.note.trim() !== '') out.push(`  - ${oneLine(m.note)}`);
  }
  out.push('', '### 예상했지만 나오지 않은 것');
  if (o.missed.length === 0) out.push('- (없음)');
  for (const id of o.missed) out.push(`- (${id}) ${oneLine(expected.get(id) ?? '')}`);
  out.push('', '### 예상하지 못한 것');
  if (o.unexpected.length === 0) out.push('- (없음)');
  for (const id of o.unexpected) out.push(`- ${sig(id)}`);
  return `${out[0]}\n${escapePayload(out.slice(1).join('\n'))}`;
}

export function setOutcomeBlock(text: string, content: string, path?: string): string {
  return replaceBlock(text, REVIEW_BLOCK.outcome, content, { kind: 'append', heading: null }, path);
}

/** Cuts a whole managed block (markers included) and one blank line after it; unchanged when absent. */
export function removeBlock(text: string, name: string, path?: string): string {
  const b = findBlock(text, name, path);
  if (!b) return text;
  const beginAt = text.lastIndexOf('<!-- r2p:begin ', b.contentStart - 1);
  const endMarker = `<!-- r2p:end ${name} -->`;
  const endAt = text.indexOf(endMarker, b.contentEnd);
  if (beginAt < 0 || endAt < 0) return text;
  let after = endAt + endMarker.length;
  if (text.startsWith('\r\n', after)) after += 2;
  else if (text.startsWith('\n', after)) after += 1;
  let head = text.slice(0, beginAt);
  const tail = text.slice(after);
  if (tail === '' || tail.startsWith('\n') || tail.startsWith('\r\n')) head = head.replace(/\n\n$/, '\n');
  return head + tail;
}
