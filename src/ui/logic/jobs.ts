import { removeCachedAudio, type AudioCacheMeta } from '../../jobs/audioCache';
import type { JobFileIO } from '../../jobs/store';

export interface UnfinishedJob {
  fingerprint: string;
  fileName: string;
  done: number;
  failed: number;
  total: number;
  /** Only writing the notes is left. */
  hasSummary: boolean;
  updatedAt: number;
  /** The recording was processed before: finishing this job updates the existing meeting. */
  reprocess?: boolean;
  /** Stopped because the server stayed unavailable. */
  serverStop?: boolean;
  /** A temporary copy of the audio is kept: resuming needs no file picker. */
  audioCache?: AudioCacheMeta;
}

export const REPROCESS_LABEL = '기존 회의 다시 처리 중';

/** null for completed or malformed jobs. */
export function toUnfinished(job: unknown): UnfinishedJob | null {
  if (!job || typeof job !== 'object') return null;
  const j = job as Record<string, unknown>;
  if (j.version !== 1 || !Array.isArray(j.segments) || j.completedAt !== undefined) return null;
  if (typeof j.fingerprint !== 'string' || j.fingerprint === '') return null;
  const segs = j.segments as { status?: unknown }[];
  return {
    fingerprint: j.fingerprint,
    fileName: typeof j.fileName === 'string' && j.fileName !== '' ? j.fileName : '(이름 없음)',
    done: segs.filter((s) => s?.status === 'done').length,
    failed: segs.filter((s) => s?.status === 'failed').length,
    total: segs.length,
    hasSummary: j.summary !== null && j.summary !== undefined,
    updatedAt: typeof j.updatedAt === 'number' ? j.updatedAt : 0,
    ...(j.stopReason === 'server' ? { serverStop: true } : {}),
    ...(cacheMeta(j.audioCache) ? { audioCache: cacheMeta(j.audioCache) } : {}),
  };
}

function cacheMeta(v: unknown): AudioCacheMeta | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const c = v as Record<string, unknown>;
  return typeof c.path === 'string' && c.path !== '' && typeof c.size === 'number' && typeof c.lastModified === 'number'
    ? { path: c.path, size: c.size, lastModified: c.lastModified }
    : undefined;
}

// Mirrors JobStore.jobPath (src/jobs/store.ts): `${pluginDir}/jobs/<fingerprint>.json`.
function jobsDir(pluginDir: string): string {
  return `${pluginDir}/jobs`;
}

/** Reads `${pluginDir}/jobs/*.json` (skips *.tmp), newest first. Never throws. */
export async function listUnfinishedJobs(io: JobFileIO, pluginDir: string): Promise<UnfinishedJob[]> {
  try {
    const files = (await io.list(jobsDir(pluginDir))).filter((p) => p.endsWith('.json'));
    const out: UnfinishedJob[] = [];
    for (const p of files) {
      try {
        const raw = await io.read(p);
        if (raw === null) continue;
        const u = toUnfinished(JSON.parse(raw));
        if (u) out.push(u);
      } catch {
        // corrupt job file: skip
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

/**
 * Fingerprints whose temporary audio copy must stay: every job file that is not known to be completed (unreadable ones
 * included, to be safe). null when the job folder cannot be listed (then nothing may be swept).
 */
export async function keptAudioFingerprints(io: JobFileIO, pluginDir: string): Promise<Set<string> | null> {
  let files: string[];
  try {
    files = (await io.list(jobsDir(pluginDir))).filter((p) => p.endsWith('.json'));
  } catch {
    return null;
  }
  const keep = new Set<string>();
  for (const p of files) {
    const stem = p.slice(p.lastIndexOf('/') + 1, -'.json'.length);
    try {
      const raw = await io.read(p);
      const j = raw === null ? null : (JSON.parse(raw) as { completedAt?: unknown });
      if (j && typeof j === 'object' && j.completedAt !== undefined) continue;
    } catch {
      /* unreadable: keep */
    }
    keep.add(stem);
  }
  return keep;
}

/** Deletes the job record and its temporary audio copy. */
export async function deleteJob(io: Pick<JobFileIO, 'list' | 'remove'>, pluginDir: string, fingerprint: string): Promise<void> {
  await io.remove(`${jobsDir(pluginDir)}/${fingerprint}.json`);
  await removeCachedAudio(io, pluginDir, fingerprint);
}

export function relativeTime(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}시간 전`;
  return `${Math.floor(h / 24)}일 전`;
}

/** '12개 구간 중 7개 완료 · 2일 전' (hasSummary: '노트 저장만 남음 · 2일 전'). */
export function unfinishedDetail(j: UnfinishedJob, now: number): string {
  const progress = j.hasSummary ? '노트 저장만 남음' : `${j.total}개 구간 중 ${j.done}개 완료`;
  return `${j.reprocess ? `${REPROCESS_LABEL} · ` : ''}${progress}${j.serverStop ? ' · 서버 오류로 멈춤' : ''}${j.audioCache ? ' · 녹음 사본 보관 중' : ''} · ${relativeTime(j.updatedAt, now)}`;
}

/** Text above the resume form: 'checking' and 'cached' when a temporary copy exists, 'pick' when the file must be chosen. */
export function resumeBannerText(j: UnfinishedJob, state: 'checking' | 'cached' | 'pick'): string {
  if (state === 'checking') return '보관해 둔 녹음 사본을 확인하는 중입니다…';
  if (state === 'cached') return `보관해 둔 녹음 사본으로 이어서 처리합니다. 이미 끝난 구간 ${j.done}개는 다시 전사하지 않습니다.`;
  return `‘${j.fileName}’ 파일을 다시 골라 주세요. 이미 끝난 구간 ${j.done}개는 다시 전사하지 않습니다.`;
}

/** Body of the confirmation before a job record is deleted. */
export function discardJobBody(j: UnfinishedJob): string {
  return `끝난 구간 기록을 지웁니다.${j.audioCache ? ' 보관 중인 녹음 사본도 함께 지웁니다.' : ''} 같은 녹음을 다시 처리하면 처음부터 전사합니다.`;
}

/** '회의.m4a · 12개 구간 중 7개 완료 · 2일 전'. */
export function describeUnfinished(j: UnfinishedJob, now: number): string {
  return `${j.fileName} · ${unfinishedDetail(j, now)}`;
}
