import { meetingNotePath, normalizeRoot } from '../../vault';

const TRANSCRIPT_SUFFIX = ' (transcript)';

function baseName(filePath: string): string {
  const name = filePath.slice(filePath.lastIndexOf('/') + 1);
  return name.endsWith('.md') ? name.slice(0, -'.md'.length) : name;
}

function prefixes(root: string): { meetings: string; transcripts: string } {
  const r = normalizeRoot(root);
  const p = r === '' ? '' : `${r}/`;
  return { meetings: `${p}Meetings/`, transcripts: `${p}Transcripts/` };
}

/** Meeting note path for a vault file (the meeting note itself or its "(transcript)" note); null otherwise. */
export function meetingPathFor(filePath: string, root: string): string | null {
  if (!filePath.endsWith('.md')) return null;
  const p = prefixes(root);
  if (filePath.startsWith(p.meetings)) return filePath;
  if (isTranscriptPath(filePath, root)) {
    try {
      return meetingNotePath(root, baseName(filePath).slice(0, -TRANSCRIPT_SUFFIX.length));
    } catch {
      return null;
    }
  }
  return null;
}

export function isTranscriptPath(filePath: string, root: string): boolean {
  return filePath.endsWith('.md') && filePath.startsWith(prefixes(root).transcripts) && baseName(filePath).endsWith(TRANSCRIPT_SUFFIX);
}
