import { describe, expect, it } from 'vitest';
import { buildTranscriptionPrompt } from '../../src/transcript/transcribe';

const base = { language: 'ko' };

describe('buildTranscriptionPrompt hints', () => {
  it('without hints has no glossary or attendee block but still forbids guessing', () => {
    const p = buildTranscriptionPrompt(base, 0);
    expect(p).not.toContain('Glossary');
    expect(p).not.toContain('Meeting attendees');
    expect(p).toContain('never invent a name');
  });

  it('lists glossary terms and attendee names, restricted to what is actually heard', () => {
    const p = buildTranscriptionPrompt({ ...base, glossary: ['AlphaDB', '베타팀'], attendees: ['김가나', '이다라'] }, 0);
    expect(p).toContain('AlphaDB, 베타팀');
    expect(p).toContain('김가나, 이다라');
    expect(p).toContain('garbled or differently pronounced');
    expect(p).toContain('only where the audio really contains');
    expect(p).toContain('do not add a listed name where nobody said it');
    expect(p).toContain('Keep the 화자N labels');
  });

  it('trims, drops empty entries and case-insensitive duplicates, and caps the list', () => {
    const many = Array.from({ length: 400 }, (_, i) => `Term${i}`);
    const p = buildTranscriptionPrompt({ ...base, glossary: ['  Alpha  DB ', 'alpha db', '', '   ', ...many], attendees: ['', '  '] }, 0);
    expect(p).toContain('Alpha DB, Term0,');
    expect(p.match(/alpha db/gi)).toHaveLength(1);
    expect(p).toContain('Term298');
    expect(p).not.toContain('Term299');
    expect(p).not.toContain('Meeting attendees');
  });

  it('omits the glossary block when every entry is blank', () => {
    expect(buildTranscriptionPrompt({ ...base, glossary: [' ', ''] }, 0)).not.toContain('Glossary');
  });
});
