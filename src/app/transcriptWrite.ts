import type { Transcript } from '../types';
import { InvalidInputError, rewriteTranscriptSpeakers } from '../vault';
import type { AppDeps } from './deps';
import type { loadMeeting } from './meeting';

export type LoadedDoc = Awaited<ReturnType<typeof loadMeeting>>['doc'];

/** Writes new speakers into the transcript note in place (only header lines change). `t` is the parsed note the
 *  caller worked from; throws InvalidInputError(stale) when the file no longer matches it. No write when unchanged. */
export async function writeTranscriptSpeakers(
  deps: AppDeps,
  doc: LoadedDoc,
  t: Transcript,
  speakers: (string | null)[],
  stale: string,
): Promise<void> {
  if (!doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const raw = await deps.vault.read(doc.transcriptPath);
  if (raw === null) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const next = rewriteTranscriptSpeakers(
    raw,
    t.utterances.map((u) => u.speaker),
    speakers,
  );
  if (next === null) throw new InvalidInputError(stale);
  if (next !== raw) await deps.vault.write(doc.transcriptPath, next);
}
