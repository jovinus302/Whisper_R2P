import { describe, expect, it } from 'vitest';
import { processRecording } from '../../src/app';
import { AudioCache, audioCacheDir, audioCachePath, type AudioCacheIO } from '../../src/jobs/audioCache';
import { deleteJob, keptAudioFingerprints, listUnfinishedJobs, resumeBannerText, toUnfinished, unfinishedDetail } from '../../src/ui/logic/jobs';
import { migrateSettings } from '../../src/settingsMigration';
import { DEFAULT_SETTINGS } from '../../src/types';
import { GITIGNORE_LINES, mergeGitignore } from '../../src/vault/scaffold';
import { fixtureSource, readFixture } from '../audio/helpers';
import { FakeIO, makeDeps, routingLlm } from '../app/helpers';

const DIR = 'plugin';

/** Binary files next to the text ones of a FakeIO, so one `remove`/`list` sees both like the real adapter. */
class FakeAudioIO implements AudioCacheIO {
  bin = new Map<string, ArrayBuffer>();
  failWrite = false;
  constructor(private readonly text: FakeIO) {}
  async exists(p: string) {
    return this.bin.has(p) || this.text.files.has(p);
  }
  async writeBinary(p: string, d: ArrayBuffer) {
    if (this.failWrite) {
      this.bin.set(p, d.slice(0, 10)); // a partial file is left behind by the failing write
      throw new Error('no space left');
    }
    this.bin.set(p, d);
  }
  async readBinary(p: string) {
    return this.bin.get(p) ?? null;
  }
  async remove(p: string) {
    this.bin.delete(p);
    await this.text.remove(p);
  }
  async list(folder: string) {
    return [...this.bin.keys(), ...(await this.text.list(folder))].filter((k) => k.startsWith(folder + '/'));
  }
  async mkdirp() {}
}

const input = () => ({
  source: fixtureSource('tone-silence.m4a'),
  title: '주간회의',
  project: '알파',
  attendees: ['김하늘'],
  startedAt: new Date(2026, 10, 30, 14, 0, 0),
});

function setup(over: Partial<typeof DEFAULT_SETTINGS> = {}, llm = routingLlm().llm) {
  const made = makeDeps(llm, over);
  const audio = new FakeAudioIO(made.io);
  const cache = new AudioCache(audio, DIR);
  made.deps.audioCache = cache;
  return { ...made, audio, cache };
}

const cancelled = { aborted: true };
const jobKey = (io: FakeIO) => [...io.files.keys()].find((k) => k.includes('/jobs/') && k.endsWith('.json'))!;

describe('audio copy of an unfinished job', () => {
  it('writes the copy when processing starts and records it in the job', async () => {
    const { deps, io, audio } = setup();
    const r = await processRecording(deps, input(), { signal: cancelled });
    expect(r.status).toBe('cancelled');
    const [path] = [...audio.bin.keys()];
    expect(path).toMatch(/^plugin\/audio-cache\/[0-9a-f]{64}\.m4a$/);
    expect(new Uint8Array(audio.bin.get(path)!)).toEqual(readFixture('tone-silence.m4a'));
    const unfinished = await listUnfinishedJobs(io, DIR);
    expect(unfinished).toHaveLength(1);
    expect(unfinished[0].audioCache).toMatchObject({ path, size: readFixture('tone-silence.m4a').length });
  });

  it('resumes from the copy without the original file', async () => {
    const { deps, io, cache } = setup();
    await processRecording(deps, input(), { signal: cancelled });
    const [job] = await listUnfinishedJobs(io, DIR);
    const file = await cache.load(job.audioCache!, job.fileName, job.fingerprint);
    expect(file).not.toBeNull();
    const r = await processRecording(deps, { ...input(), source: { blob: file!, name: file!.name, lastModified: file!.lastModified } }, {});
    expect(r.status).toBe('done');
  });

  it('does not rewrite a valid copy on resume', async () => {
    const { deps, audio } = setup();
    await processRecording(deps, input(), { signal: cancelled });
    let writes = 0;
    const orig = audio.writeBinary.bind(audio);
    audio.writeBinary = async (p, d) => {
      writes++;
      return orig(p, d);
    };
    await processRecording(deps, input(), { signal: cancelled });
    expect(writes).toBe(0);
  });

  it('falls back (null) when the copy is missing, has another size, or is another recording', async () => {
    const { deps, io, audio, cache } = setup();
    await processRecording(deps, input(), { signal: cancelled });
    const [job] = await listUnfinishedJobs(io, DIR);
    const meta = job.audioCache!;
    expect(await cache.load({ ...meta, size: meta.size + 1 }, job.fileName, job.fingerprint)).toBeNull();
    expect(await cache.load(meta, job.fileName, 'other-fingerprint')).toBeNull();
    expect(await cache.load({ ...meta, lastModified: meta.lastModified + 1 }, job.fileName, job.fingerprint)).toBeNull();
    const bytes = new Uint8Array(audio.bin.get(meta.path)!);
    audio.bin.set(meta.path, bytes.slice(0, bytes.length - 1).buffer);
    expect(await cache.load(meta, job.fileName, job.fingerprint)).toBeNull();
    audio.bin.delete(meta.path);
    expect(await cache.load(meta, job.fileName, job.fingerprint)).toBeNull();
    expect(await cache.isValid(meta, meta.size)).toBe(false);
  });

  it('deletes the copy when the job finishes successfully', async () => {
    const { deps, audio, io } = setup();
    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('done');
    expect(audio.bin.size).toBe(0);
    const job = JSON.parse(io.files.get(jobKey(io))!);
    expect(job.audioCache).toBeUndefined();
    expect(job.completedAt).toBeDefined();
  });

  it('keeps the copy while the run is only partial', async () => {
    const { llm } = routingLlm({ transcribe: () => new Error('boom') });
    const { deps, audio } = setup({}, llm);
    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('partial');
    expect(audio.bin.size).toBe(1);
  });

  it('deleteJob (discard) removes the job record and the copy', async () => {
    const { deps, io, audio } = setup();
    await processRecording(deps, input(), { signal: cancelled });
    const [job] = await listUnfinishedJobs(io, DIR);
    audio.bin.set(`${DIR}/audio-cache/other.m4a`, new ArrayBuffer(4));
    await deleteJob(audio, DIR, job.fingerprint);
    expect(await listUnfinishedJobs(io, DIR)).toEqual([]);
    expect([...audio.bin.keys()]).toEqual([`${DIR}/audio-cache/other.m4a`]);
  });

  it('a restarted (superseded) job reuses the same copy path', async () => {
    const { deps, audio, io } = setup();
    await processRecording(deps, input(), { signal: cancelled });
    const key = jobKey(io);
    const job = JSON.parse(io.files.get(key)!);
    job.plan.overlapSeconds += 1; // make the stored plan differ
    delete job.basePlan;
    io.files.set(key, JSON.stringify(job));
    await processRecording(deps, input(), { signal: cancelled, onPlanMismatch: async () => 'restart' });
    expect(audio.bin.size).toBe(1);
    expect(JSON.parse(io.files.get(key)!).audioCache.path).toBe([...audio.bin.keys()][0]);
  });

  it('sweeps copies that no unfinished job needs (and respects a running job)', async () => {
    const { deps, io, audio, cache } = setup();
    await processRecording(deps, input(), { signal: cancelled });
    const [job] = await listUnfinishedJobs(io, DIR);
    audio.bin.set(`${audioCacheDir(DIR)}/orphan1.m4a`, new ArrayBuffer(4));
    audio.bin.set(`${audioCacheDir(DIR)}/orphan2.mp4`, new ArrayBuffer(4));
    const keep = await keptAudioFingerprints(io, DIR);
    expect(keep).toEqual(new Set([job.fingerprint]));
    expect(await cache.sweep(keep!, () => true)).toBe(0);
    expect(await cache.sweep(keep!)).toBe(2);
    expect([...audio.bin.keys()]).toEqual([job.audioCache!.path]);
  });

  it('keptAudioFingerprints skips completed jobs, keeps unreadable ones, and is null when listing fails', async () => {
    const io = new FakeIO();
    io.files.set(`${DIR}/jobs/done.json`, JSON.stringify({ version: 1, completedAt: 1 }));
    io.files.set(`${DIR}/jobs/open.json`, JSON.stringify({ version: 1 }));
    io.files.set(`${DIR}/jobs/bad.json`, '{not json');
    expect(await keptAudioFingerprints(io, DIR)).toEqual(new Set(['open', 'bad']));
    io.list = async () => {
      throw new Error('io');
    };
    expect(await keptAudioFingerprints(io, DIR)).toBeNull();
  });

  it('a failing write does not fail the run and leaves no copy or record', async () => {
    const { deps, audio, io } = setup();
    audio.failWrite = true;
    const r = await processRecording(deps, input(), {});
    expect(r.status).toBe('done');
    expect(audio.bin.size).toBe(0);
    expect(JSON.parse(io.files.get(jobKey(io))!).audioCache).toBeUndefined();
  });

  it('a cache that throws outright is tolerated', async () => {
    const { deps } = setup();
    deps.audioCache!.isValid = async () => {
      throw new Error('boom');
    };
    expect((await processRecording(deps, input(), {})).status).toBe('done');
  });

  it('keeps no copy when the setting is off, and when no cache is wired', async () => {
    const off = setup({ keepAudioCopy: false });
    await processRecording(off.deps, input(), { signal: cancelled });
    expect(off.audio.bin.size).toBe(0);
    const none = makeDeps(routingLlm().llm);
    expect((await processRecording(none.deps, input(), { signal: cancelled })).status).toBe('cancelled');
  });

  it('an old job without a copy is listed without audioCache and asks for the file', async () => {
    const { deps, io } = setup({ keepAudioCopy: false });
    await processRecording(deps, input(), { signal: cancelled });
    const [job] = await listUnfinishedJobs(io, DIR);
    expect(job.audioCache).toBeUndefined();
    expect(resumeBannerText(job, 'pick')).toContain('다시 골라');
    expect(unfinishedDetail(job, Date.now())).not.toContain('사본');
  });
});

describe('copy-related texts, settings, gitignore', () => {
  it('shows the copy on the card and no file request in the cached banner', () => {
    const j = toUnfinished({ version: 1, fingerprint: 'f', fileName: 'a.m4a', segments: [], audioCache: { path: 'p', size: 1, lastModified: 2 } })!;
    expect(j.audioCache).toEqual({ path: 'p', size: 1, lastModified: 2 });
    expect(unfinishedDetail(j, Date.now())).toContain('녹음 사본 보관 중');
    expect(resumeBannerText(j, 'cached')).not.toContain('골라');
    expect(toUnfinished({ version: 1, fingerprint: 'f', segments: [], audioCache: { path: 5 } })!.audioCache).toBeUndefined();
  });

  it('defaults to on and migration drops a non-boolean value', () => {
    expect(DEFAULT_SETTINGS.keepAudioCopy).toBe(true);
    expect(migrateSettings({ keepAudioCopy: false })).toMatchObject({ keepAudioCopy: false });
    expect('keepAudioCopy' in migrateSettings({ keepAudioCopy: 'no' })!).toBe(false);
  });

  it('ignores the cache folder in new and existing plugin-managed .gitignore files, without clobbering edits', () => {
    const line = '.obsidian/plugins/r2p-meeting-notes/audio-cache/';
    expect(GITIGNORE_LINES).toContain(line);
    expect(mergeGitignore(null)).toContain(line);
    const old = '# mine\nsecret/\n# R2P\n.obsidian/plugins/r2p-meeting-notes/jobs/\n';
    const merged = mergeGitignore(old)!;
    expect(merged.startsWith(old)).toBe(true);
    expect(merged.split('\n').filter((l) => l === line)).toHaveLength(1);
    expect(mergeGitignore(merged)).toBeNull();
  });

  it('builds the cache path from the fingerprint and a sanitised extension', () => {
    expect(audioCachePath('p', 'ab', '회의.M4A')).toBe('p/audio-cache/ab.m4a');
    expect(audioCachePath('p', 'ab', 'x')).toBe('p/audio-cache/ab.m4a');
    expect(audioCachePath('p', 'ab', 'a.b/../c')).toBe('p/audio-cache/ab.m4a');
  });
});
