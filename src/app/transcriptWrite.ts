import type { Transcript } from '../types';
import { InvalidInputError, noteNameFromPath, renderTranscriptNote } from '../vault';
import type { AppDeps } from './deps';
import type { loadMeeting } from './meeting';

export type LoadedDoc = Awaited<ReturnType<typeof loadMeeting>>['doc'];

/** Re-renders a parsed transcript one block per utterance (`keepTurns`), so edits never merge rows or drop line breaks. */
export async function writeTranscriptNote(deps: AppDeps, doc: LoadedDoc, t: Transcript): Promise<void> {
  if (!doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const fm = doc.frontmatter;
  await deps.vault.write(
    doc.transcriptPath,
    renderTranscriptNote({
      name: noteNameFromPath(doc.transcriptPath),
      meetingName: doc.name,
      title: fm.title,
      date: fm.date,
      transcript: t,
      fingerprint: fm.fingerprint,
      keepTurns: true,
    }),
  );
}
