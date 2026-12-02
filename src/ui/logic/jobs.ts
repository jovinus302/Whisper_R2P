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
  };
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

export async function deleteJob(io: JobFileIO, pluginDir: string, fingerprint: string): Promise<void> {
  await io.remove(`${jobsDir(pluginDir)}/${fingerprint}.json`);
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
  return `${j.reprocess ? `${REPROCESS_LABEL} · ` : ''}${progress}${j.serverStop ? ' · 서버 오류로 멈춤' : ''} · ${relativeTime(j.updatedAt, now)}`;
}

/** '회의.m4a · 12개 구간 중 7개 완료 · 2일 전'. */
export function describeUnfinished(j: UnfinishedJob, now: number): string {
  return `${j.fileName} · ${unfinishedDetail(j, now)}`;
}
