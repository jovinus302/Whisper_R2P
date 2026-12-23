/**
 * People: usage of a name across meetings, cleanup of orphan stubs, delete and rename-everywhere.
 * `trashOrphanStubs` / `findPeopleUsage` never call a serial op (they run inside assignSpeakers / Clova / assistant).
 */
import { countSpeakerLabels } from '../context';
import { validateGlossaryTerm, validateGlossaryVariant } from '../glossary/model';
import { readKinds, readUserNames } from '../kinds/store';
import { renameSpeakers } from '../transcript';
import {
  BLOCK,
  InvalidInputError,
  SPEAKER_LABEL_RE,
  UNSORTED_PROJECT,
  contextPackPath,
  ensurePeopleStubs,
  findBlock,
  isUntouchedStub,
  listMeetings,
  listPeople,
  normalizeRoot,
  normalizeSpeakerName,
  personKey,
  personNotePath,
  projectNotePath,
  readMeetingDoc,
  readPeople,
  readTranscriptForMeeting,
  trashPersonNote,
  unwikilink,
} from '../vault';
import { serialMeetingOp } from './assignProject';
import { notesConfig, type AppDeps } from './deps';
import { saveGlossaryEntry } from './glossary';
import { loadMeeting } from './meeting';
import { ruleKindForRename } from './meetingKind';
import { renameWholeNow } from './speakers';
import { MAX_UNDO_BYTES, recordingVault, type UndoRecord } from './undo';

export interface PersonUsageMeeting {
  path: string;
  title: string;
  date: string;
  reviewed: boolean;
  /** Utterances whose speaker is this person. */
  speaker: number;
  attendee: boolean;
  /** `role_map` pairs (minutes import) whose person is this name. */
  roleMap: number;
  /** Whole-word mentions in the canonical summary. */
  mention: number;
  /** Actual speaker/attendee spellings in this meeting with the same key. */
  spellings: string[];
  /** Project move not finished (the meeting cannot be renamed). */
  moving: boolean;
}
export interface PersonUsage {
  name: string;
  meetings: PersonUsageMeeting[];
  unreadable: string[];
}
type Progress = (i: number, n: number) => void;
type Signal = { cancelled: boolean };
type SkipFn = (path: string) => string | null;

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const squash = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
const rootOf = (deps: AppDeps): string => normalizeRoot(notesConfig(deps.settings).rootFolder);

/** Scans every meeting (newest first) for the given names. Key of the map = `personKey(name)`. */
export async function findPeopleUsage(
  deps: AppDeps,
  names: string[],
  o: { onProgress?: Progress; signal?: Signal } = {},
): Promise<Map<string, PersonUsage>> {
  const root = rootOf(deps);
  const out = new Map<string, PersonUsage>();
  const needles: { key: string; name: string; needle: string }[] = [];
  for (const name of names) {
    const key = personKey(name);
    if (out.has(key)) continue;
    out.set(key, { name, meetings: [], unreadable: [] });
    needles.push({ key, name, needle: squash(name) });
  }
  if (needles.length === 0) return out;
  const refs = await listMeetings(deps.vault, root, deps.now());
  for (let i = 0; i < refs.length; i++) {
    if (i % 5 === 0) {
      await tick();
      if (o.signal?.cancelled) return out;
    }
    o.onProgress?.(i + 1, refs.length);
    const ref = refs[i];
    try {
      const text = await deps.vault.read(ref.path);
      if (text === null) throw new Error('missing');
      const doc = await readMeetingDoc(deps.vault, ref.path);
      const tText = doc.transcriptPath ? await deps.vault.read(doc.transcriptPath) : null;
      // prefilter without parsing: letters and digits only, so `박/구름` and `박 구름` still match
      const hay = squash(text) + '|' + (tText === null ? '' : squash(tText));
      const hit = needles.filter((n) => n.needle === '' || hay.includes(n.needle));
      if (hit.length === 0) continue;
      const transcript = await readTranscriptForMeeting(deps.vault, root, doc);
      const block = findBlock(text, BLOCK.canonical, ref.path);
      const payload = block ? block.content.slice(block.content.indexOf('\n') + 1) : '';
      const attendees = doc.frontmatter.attendees.map((a) => unwikilink(a));
      for (const n of hit) {
        const spellings = new Set<string>();
        let speaker = 0;
        for (const u of transcript?.utterances ?? []) {
          if (u.speaker && personKey(u.speaker) === n.key) {
            speaker += 1;
            spellings.add(u.speaker);
          }
        }
        let attendee = false;
        for (const a of attendees) {
          if (a !== '' && personKey(a) === n.key) {
            attendee = true;
            spellings.add(a);
          }
        }
        const mention = countSpeakerLabels(payload, [n.name, ...spellings]);
        let roleMap = 0;
        for (const person of Object.values(doc.frontmatter.roleMap ?? {})) {
          if (personKey(person) === n.key) {
            roleMap += 1;
            spellings.add(person);
          }
        }
        if (speaker === 0 && !attendee && mention === 0 && roleMap === 0) continue;
        out.get(n.key)?.meetings.push({
          path: ref.path,
          title: doc.frontmatter.title,
          date: ref.date as string,
          reviewed: doc.frontmatter.status === 'reviewed',
          speaker,
          attendee,
          roleMap,
          mention,
          spellings: [...spellings],
          moving: doc.frontmatter.movingFrom !== null,
        });
      }
    } catch {
      for (const u of out.values()) u.unreadable.push(ref.path);
    }
  }
  return out;
}

function noUsage(u: PersonUsage | undefined): boolean {
  return !u || (u.meetings.length === 0 && u.unreadable.length === 0);
}

/** Trashes untouched stubs of `names` that no meeting uses; `keep` names are protected. Never throws. */
export async function trashOrphanStubs(
  deps: AppDeps,
  names: string[],
  keep: string[],
): Promise<{ trashed: string[]; warnings: string[] }> {
  const root = rootOf(deps);
  const keepKeys = new Set(keep.map((k) => personKey(k)));
  const trashed: string[] = [];
  const warnings: string[] = [];
  try {
    const cands: string[] = [];
    for (const n of names) {
      const name = normalizeSpeakerName(n);
      if (name === '' || SPEAKER_LABEL_RE.test(name) || keepKeys.has(personKey(name))) continue;
      if (cands.some((c) => personKey(c) === personKey(name))) continue;
      const text = await deps.vault.read(personNotePath(root, name));
      if (text !== null && isUntouchedStub(text)) cands.push(name);
    }
    if (cands.length === 0) return { trashed, warnings };
    const usage = await findPeopleUsage(deps, cands);
    for (const name of cands) {
      if (!noUsage(usage.get(personKey(name)))) continue;
      const r = await trashPersonNote(deps.vault, root, name, { onlyStub: true });
      if (r === 'trashed') trashed.push(name);
    }
  } catch {
    warnings.push('쓰지 않는 인물 노트를 정리하지 못했습니다.');
  }
  return { trashed, warnings };
}

export function validatePersonName(raw: string): { name: string } | { error: string } {
  const name = normalizeSpeakerName(raw);
  if (name === '') return { error: '이름을 입력해 주세요.' };
  if (SPEAKER_LABEL_RE.test(name)) return { error: '‘화자 1’ 같은 번호 이름은 쓸 수 없습니다.' };
  if (name.length > 60) return { error: '이름은 60자 이내로 입력해 주세요.' };
  return { name };
}

export interface PersonRenamePreview {
  from: string;
  to: string;
  items: (PersonUsageMeeting & { skip: string | null })[];
  /** Meetings whose automatic (or absent) kind the rules will set differently once the name changed. */
  kindChanges: number;
  people: 'merge' | 'create' | 'kept-touched' | 'kept-case' | 'none';
  estimatedBytes: number;
  tooLargeForUndo: boolean;
}

function unreadableItem(path: string): PersonRenamePreview['items'][number] {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
  return {
    path,
    title: name,
    date: name.slice(0, 10),
    reviewed: false,
    speaker: 0,
    attendee: false,
    roleMap: 0,
    mention: 0,
    spellings: [],
    moving: false,
    skip: '회의 노트를 읽지 못했습니다',
  };
}

export async function previewPersonRename(
  deps: AppDeps,
  from: string,
  to: string,
  o: { onProgress?: Progress; signal?: Signal; skip?: SkipFn } = {},
): Promise<PersonRenamePreview> {
  const root = rootOf(deps);
  const usage = (await findPeopleUsage(deps, [from], o)).get(personKey(from));
  const items: PersonRenamePreview['items'] = [];
  let bytes = 0;
  const extra = new Set<string>();
  let kindChanges = 0;
  // the kind rules, read once; a failure only loses the hint
  const rules = await (async () => {
    const kinds = await readKinds(deps.vault, root);
    if (kinds.kinds.length === 0) return null;
    return { kinds: kinds.kinds, me: [...(await readUserNames(deps.vault, root, kinds)), ...kinds.me] };
  })().catch(() => null);
  for (const m of usage?.meetings ?? []) {
    const skip = m.moving
      ? '프로젝트 이동이 끝나지 않은 회의입니다'
      : o.skip?.(m.path)
        ? '지금 처리 중인 회의입니다'
        : null;
    items.push({ ...m, skip });
    if (skip) continue;
    try {
      const doc = await readMeetingDoc(deps.vault, m.path);
      bytes += 2 * ((await deps.vault.read(m.path))?.length ?? 0);
      if (doc.transcriptPath) bytes += 2 * ((await deps.vault.read(doc.transcriptPath))?.length ?? 0);
      const fm = doc.frontmatter;
      if (rules && (fm.meetingKind === null || fm.meetingKindAuto)) {
        const t = await readTranscriptForMeeting(deps.vault, root, doc);
        const map = renameMap(m.spellings, from, to);
        const attendees = fm.attendees.map((a) => (Object.prototype.hasOwnProperty.call(map, a) ? map[a] : a));
        const rule = ruleKindForRename(rules.kinds, rules.me, { ...fm, attendees }, t ? renameSpeakers(t, map) : null);
        if (rule.kind !== null && rule.kind !== fm.meetingKind) kindChanges += 1;
      }
      const p = doc.frontmatter.project;
      if (p && p !== UNSORTED_PROJECT) {
        extra.add(projectNotePath(root, p));
        extra.add(contextPackPath(root, p));
      }
    } catch {
      /* estimate only */
    }
  }
  for (const p of extra) bytes += 2 * ((await deps.vault.read(p))?.length ?? 0);
  for (const r of usage?.unreadable ?? []) items.push(unreadableItem(r));

  let people: PersonRenamePreview['people'] = 'none';
  const note = await deps.vault.read(personNotePath(root, from));
  if (note !== null) {
    if (personKey(from) === personKey(to)) people = 'kept-case';
    else if (!isUntouchedStub(note)) people = 'kept-touched';
    else {
      const names = await listPeople(deps.vault, root);
      people = names.some((n) => personKey(n) === personKey(to)) ? 'merge' : 'create';
    }
  }
  return { from, to, items, kindChanges, people, estimatedBytes: bytes, tooLargeForUndo: bytes > MAX_UNDO_BYTES };
}

export interface PersonRenameResult {
  done: string[];
  failed: { path: string; reason: string }[];
  skipped: { path: string; reason: string }[];
  people: { trashed: string[]; created: string[]; note: string | null };
  glossary: boolean;
  warnings: string[];
  undo: UndoRecord | null;
}

/** Old spellings of one person in a meeting (plus `from`) -> the new name. */
function renameMap(spellings: string[], from: string, to: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const label of [...spellings, from]) if (label !== '' && label !== to) map[label] = to;
  return map;
}

async function renamePersonInMeetingNow(deps: AppDeps, path: string, from: string, to: string): Promise<void> {
  const { doc, transcript } = await loadMeeting(deps, path);
  if (doc.frontmatter.movingFrom !== null) throw new InvalidInputError('프로젝트 이동이 끝나지 않은 회의입니다');
  const key = personKey(from);
  const found = [
    ...(transcript?.utterances ?? []).map((u) => u.speaker ?? ''),
    ...doc.frontmatter.attendees.map((a) => unwikilink(a)),
    ...Object.values(doc.frontmatter.roleMap ?? {}),
  ].filter((n) => n !== '' && personKey(n) === key);
  await renameWholeNow(deps, path, doc, transcript, renameMap(found, from, to));
}

export async function applyPersonRename(
  deps: AppDeps,
  preview: PersonRenamePreview,
  o: { remember?: boolean; skip?: SkipFn; onProgress?: Progress } = {},
): Promise<PersonRenameResult> {
  const { from, to } = preview;
  const root = rootOf(deps);
  const rec = recordingVault(deps.vault);
  const batch: AppDeps = { ...deps, vault: rec.vault };
  const done: string[] = [];
  const failed: PersonRenameResult['failed'] = [];
  const skipped: PersonRenameResult['skipped'] = [];
  const warnings: string[] = [];
  const todo = preview.items.filter((it) => {
    if (it.skip) {
      skipped.push({ path: it.path, reason: it.skip });
      return false;
    }
    return true;
  });
  for (let i = 0; i < todo.length; i++) {
    const path = todo[i].path;
    o.onProgress?.(i + 1, todo.length);
    if (o.skip?.(path)) {
      skipped.push({ path, reason: '지금 처리 중인 회의입니다' });
      continue;
    }
    try {
      await serialMeetingOp(() => renamePersonInMeetingNow(batch, path, from, to));
      done.push(path);
    } catch (e) {
      failed.push({ path, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  const people: PersonRenameResult['people'] = { trashed: [], created: [], note: null };
  let glossary = false;
  await serialMeetingOp(async () => {
    const replaceStub = preview.people === 'merge' || preview.people === 'create';
    if (preview.people !== 'kept-touched' && preview.people !== 'kept-case') {
      const r = await ensurePeopleStubs(batch.vault, root, [to], deps.now());
      people.created = r.created;
      if (r.failed.length > 0) warnings.push(`사람 노트를 만들지 못했습니다: ${r.failed.join(', ')}`);
    }
    if (replaceStub) {
      if (failed.length > 0 || skipped.length > 0) {
        warnings.push(`일부 회의를 바꾸지 못해 ‘${from}’ 인물 노트는 남겨 두었습니다.`);
      } else {
        try {
          const t = await trashPersonNote(batch.vault, root, from, { onlyStub: true });
          if (t === 'trashed') people.trashed.push(from);
          else if (t === 'unsupported') warnings.push('휴지통을 쓸 수 없어 인물 노트는 그대로 둡니다.');
        } catch {
          warnings.push('쓰지 않는 인물 노트를 정리하지 못했습니다.');
        }
      }
    } else if (preview.people === 'kept-touched') {
      people.note = `‘${from}’ 인물 노트에 직접 쓴 내용이 있어 그대로 두었습니다. Obsidian에서 파일 이름을 바꾸면 링크도 함께 바뀝니다.`;
    }
    if (o.remember) {
      const msg = validateGlossaryTerm(to) ?? validateGlossaryVariant(from, to);
      if (msg) warnings.push(`용어집에는 기억하지 못했습니다: ${msg}`);
      else {
        try {
          await saveGlossaryEntry(batch, { term: to, category: '사람', variants: [from] }, 'merge');
          glossary = true;
        } catch (e) {
          warnings.push(`용어집에는 기억하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  });
  const undo = rec.take(`사람 이름 바꾸기 (회의 ${done.length}개)`, deps.now().getTime());
  return { done, failed, skipped, people, glossary, warnings, undo };
}

/** Deletes (trashes) a People note. Refused while any meeting uses the name as a speaker or attendee. */
export function deletePerson(
  deps: AppDeps,
  name: string,
  o: { allowTouched: boolean },
): Promise<{ status: 'trashed' | 'in-use' | 'touched' | 'missing' | 'unsupported'; usage: PersonUsage | null }> {
  return serialMeetingOp(async () => {
    const usage = (await findPeopleUsage(deps, [name])).get(personKey(name)) ?? null;
    if (usage?.meetings.some((m) => m.speaker > 0 || m.attendee)) return { status: 'in-use' as const, usage };
    const status = await trashPersonNote(deps.vault, rootOf(deps), name, { onlyStub: !o.allowTouched });
    return { status, usage };
  });
}

/** Trashes every untouched stub that no meeting mentions at all. Nothing when a meeting could not be read. */
export function trashUnusedStubs(deps: AppDeps, onProgress?: Progress): Promise<{ trashed: string[]; warnings: string[] }> {
  return serialMeetingOp(async () => {
    const root = rootOf(deps);
    const stubs = (await readPeople(deps.vault, root)).filter((p) => p.stub);
    const trashed: string[] = [];
    const warnings: string[] = [];
    if (stubs.length === 0) return { trashed, warnings };
    const usage = await findPeopleUsage(
      deps,
      stubs.map((s) => s.name),
      { onProgress },
    );
    const first = usage.values().next().value as PersonUsage | undefined;
    if (first && first.unreadable.length > 0) {
      warnings.push('읽지 못한 회의가 있어 정리하지 않았습니다.');
      return { trashed, warnings };
    }
    for (const s of stubs) {
      if (!noUsage(usage.get(personKey(s.name)))) continue;
      try {
        if ((await trashPersonNote(deps.vault, root, s.name, { onlyStub: true })) === 'trashed') trashed.push(s.name);
      } catch {
        warnings.push('쓰지 않는 인물 노트를 정리하지 못했습니다.');
      }
    }
    return { trashed, warnings };
  });
}
