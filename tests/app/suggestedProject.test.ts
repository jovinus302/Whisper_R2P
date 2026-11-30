import { describe, expect, it } from 'vitest';
import { assignMeetingToProject, listInboxMeetings, summarizeAndWrite } from '../../src/app';
import { readMeetingDoc } from '../../src/vault';
import { patchFrontmatter } from '../../src/vault/yaml';
import { parseMeetingNote } from '../../src/vault/meetingNote';
import { FakeVault } from '../vault/fakeVault';
import { makeMeta, makeTranscript } from '../llm/fixtures';
import { makeDeps, routingLlm } from './helpers';

const classifyTo = (project: string | null) => () => ({ project, is_new: false, confidence: 'high', reason: '테스트' });

/** Vault with one existing project ("알파") so that automatic classification runs. */
async function withProject() {
  const { llm } = routingLlm();
  const ctx = makeDeps(llm);
  await summarizeAndWrite(ctx.deps, { meta: makeMeta({ project: '알파', title: '첫회의' }), transcript: makeTranscript() });
  return ctx;
}

const SECOND = (over = {}) => makeMeta({ title: '둘째회의', date: '2026-11-30', startTime: '16:00', project: '', ...over });

describe('suggested_project persistence', () => {
  it('is persisted for an Unsorted meeting with a suggestion and returned by listInboxMeetings', async () => {
    const first = await withProject();
    const { llm } = routingLlm({ classify: classifyTo('베타') });
    const { deps, vault } = makeDeps(llm, {}, first.vault);
    const r = await summarizeAndWrite(deps, { meta: SECOND(), transcript: makeTranscript() });
    expect(r.project.suggestedProject).toBe('베타');
    const path = r.meeting.meetingPath;
    expect(vault.get(path)).toContain('suggested_project: 베타');
    const doc = await readMeetingDoc(vault, path);
    expect(doc.frontmatter.suggestedProject).toBe('베타');
    const inbox = await listInboxMeetings(deps);
    expect(inbox).toHaveLength(1);
    expect(inbox[0].suggestedProject).toBe('베타');
  });

  it('is absent when there is no suggestion, and cleared on in-place reprocess', async () => {
    const first = await withProject();
    const withSuggestion = makeDeps(routingLlm({ classify: classifyTo('베타') }).llm, {}, first.vault);
    const r = await summarizeAndWrite(withSuggestion.deps, { meta: SECOND(), transcript: makeTranscript() });
    const path = r.meeting.meetingPath;
    expect(first.vault.get(path)).toContain('suggested_project');

    // reprocess in place with a classifier that names nothing: the key goes away
    const none = makeDeps(routingLlm({ classify: classifyTo(null) }).llm, {}, first.vault);
    const r2 = await summarizeAndWrite(none.deps, { meta: SECOND(), transcript: makeTranscript(), reprocessPath: path });
    expect(r2.project.suggestedProject).toBeUndefined();
    expect(first.vault.get(path)).not.toContain('suggested_project');
    expect((await listInboxMeetings(none.deps))[0].suggestedProject).toBeUndefined();

    // reprocess with a different suggestion: the key is updated
    const other = makeDeps(routingLlm({ classify: classifyTo('감마') }).llm, {}, first.vault);
    await summarizeAndWrite(other.deps, { meta: SECOND(), transcript: makeTranscript(), reprocessPath: path });
    expect(first.vault.get(path)).toContain('suggested_project: 감마');
  });

  it('is removed once the meeting is assigned to a project; text outside the frontmatter is unchanged', async () => {
    const first = await withProject();
    const ctx = makeDeps(routingLlm({ classify: classifyTo('베타') }).llm, {}, first.vault);
    const r = await summarizeAndWrite(ctx.deps, { meta: SECOND(), transcript: makeTranscript() });
    const path = r.meeting.meetingPath;
    const before = first.vault.get(path);
    await assignMeetingToProject(ctx.deps, path, '베타');
    const after = first.vault.get(path);
    expect(after).not.toContain('suggested_project');
    expect(after).toContain('project: "[[베타]]"');
    const body = (t: string) => t.replace(/^---\n[\s\S]*?\n---\n/, '');
    expect(body(after)).toBe(body(before));
    expect(await listInboxMeetings(ctx.deps)).toEqual([]);
  });

  it('a legacy note without the key parses as before, and the key round-trips through patchFrontmatter', async () => {
    const first = await withProject();
    const ctx = makeDeps(routingLlm({ classify: classifyTo('베타') }).llm, {}, first.vault);
    const r = await summarizeAndWrite(ctx.deps, { meta: SECOND(), transcript: makeTranscript() });
    const path = r.meeting.meetingPath;
    const text = first.vault.get(path);
    const legacy = patchFrontmatter(text, [], ['suggested_project']);
    expect(legacy).not.toContain('suggested_project');
    const doc = parseMeetingNote(path, legacy);
    expect(doc.frontmatter.suggestedProject).toBeUndefined();
    expect('suggestedProject' in doc.frontmatter).toBe(false);
    expect(parseMeetingNote(path, text).frontmatter.suggestedProject).toBe('베타');
    expect(parseMeetingNote(path, patchFrontmatter(legacy, [['suggested_project', '델타: 팀']])).frontmatter.suggestedProject).toBe('델타: 팀');
  });
});

describe('scaffold tolerates Obsidian "already exists" errors', () => {
  class ObsidianLikeVault extends FakeVault {
    /** Files Obsidian's cache does not know about (e.g. dotfiles) but that are on disk. */
    hidden = new Set<string>(['.gitignore']);
    racy = new Set<string>(['R2P', 'R2P/Inbox']);
    async read(path: string) {
      return this.hidden.has(path) ? null : super.read(path);
    }
    async exists(path: string) {
      return this.hidden.has(path) ? false : super.exists(path);
    }
    async write(path: string, content: string) {
      if (this.hidden.has(path)) throw new Error('File already exists.');
      return super.write(path, content);
    }
    async mkdirp(folder: string) {
      // a stale cache makes the adapter try to create a folder that is already on disk (once)
      if (this.racy.delete(folder)) throw new Error('Folder already exists.');
      return super.mkdirp(folder);
    }
  }

  it('first assign returns no scaffold warning', async () => {
    const vault = new ObsidianLikeVault();
    const { llm } = routingLlm();
    const { deps } = makeDeps(llm, {}, vault);
    const sw = await summarizeAndWrite(deps, { meta: makeMeta({ project: '' }), transcript: makeTranscript() });
    expect(sw.warnings.filter((w) => w.includes('초기 설정'))).toEqual([]);
    deps.settings.scaffolded = false;
    const r = await assignMeetingToProject(deps, sw.meeting.meetingPath, '알파');
    expect(r.warnings.filter((w) => w.includes('초기 설정'))).toEqual([]);
    expect(deps.settings.scaffolded).toBe(true);
  });
});
