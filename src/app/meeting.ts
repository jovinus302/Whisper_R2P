import { readProjectContext } from '../context';
import type { Transcript } from '../types';
import {
  UNSORTED_PROJECT,
  normalizeRoot,
  readMeetingDoc,
  readTranscriptForMeeting,
  type MeetingDoc,
  type ProjectContext,
} from '../vault';
import { notesConfig, type AppDeps } from './deps';

export interface LoadedMeeting {
  doc: MeetingDoc;
  transcript: Transcript | null;
  project: ProjectContext | null;
}

/** Reads a meeting note with its transcript and project context (null for Unsorted / missing project note). */
export async function loadMeeting(deps: Pick<AppDeps, 'vault' | 'settings'>, meetingPath: string): Promise<LoadedMeeting> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const doc = await readMeetingDoc(deps.vault, meetingPath);
  const transcript = await readTranscriptForMeeting(deps.vault, root, doc);
  const p = doc.frontmatter.project;
  const project = p && p !== UNSORTED_PROJECT ? await readProjectContext(deps.vault, root, p) : null;
  return { doc, transcript, project };
}
