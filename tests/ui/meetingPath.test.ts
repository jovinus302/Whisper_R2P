import { describe, expect, it } from 'vitest';
import { isTranscriptPath, meetingPathFor } from '../../src/ui/logic/meetingPath';

const MEETING = 'Meetings/2026/11/2026-11-30 1430 회의.md';
const TRANSCRIPT = 'Transcripts/2026/11/2026-11-30 1430 회의 (transcript).md';

describe('meetingPathFor', () => {
  for (const root of ['R2P', '']) {
    const p = (x: string): string => (root ? `${root}/${x}` : x);
    it(`resolves meeting and transcript notes (root '${root}')`, () => {
      expect(meetingPathFor(p(MEETING), root)).toBe(p(MEETING));
      expect(meetingPathFor(p(TRANSCRIPT), root)).toBe(p(MEETING));
      expect(isTranscriptPath(p(TRANSCRIPT), root)).toBe(true);
      expect(isTranscriptPath(p(MEETING), root)).toBe(false);
    });
  }

  it('returns null for other notes and non-markdown files', () => {
    expect(meetingPathFor('R2P/Projects/Alpha.md', 'R2P')).toBeNull();
    expect(meetingPathFor('R2P/Transcripts/2026/11/plain.md', 'R2P')).toBeNull();
    expect(meetingPathFor('R2P/Meetings/2026/11/audio.m4a', 'R2P')).toBeNull();
    expect(meetingPathFor('Meetings/x.md', 'R2P')).toBeNull();
  });

  it('normalizes the root', () => {
    expect(meetingPathFor(`R2P/${MEETING}`, '/R2P/')).toBe(`R2P/${MEETING}`);
    expect(meetingPathFor(`R2P/${TRANSCRIPT}`, ' /R2P/ ')).toBe(`R2P/${MEETING}`);
  });

  it('returns null for a transcript whose name has no date', () => {
    expect(meetingPathFor('R2P/Transcripts/x (transcript).md', 'R2P')).toBeNull();
  });
});
