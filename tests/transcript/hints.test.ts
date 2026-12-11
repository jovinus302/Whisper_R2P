import { describe, expect, it } from 'vitest';
import { capTerms, mergeTerms } from '../../src/app/hints';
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
    expect(p).toContain('a title alone');
    expect(p).toContain('Never add a name where nobody said one.');
    expect(p).toContain('This list contains no person names');
    expect(p).toContain('Never write a person');
    expect(p).toContain('Keep the 화자N labels');
  });

  it('has no People block: a People name that is not in the hints never reaches the prompt', () => {
    const p = buildTranscriptionPrompt({ ...base, glossary: ['AlphaDB'], attendees: [] }, 0);
    expect(p).not.toContain('가나다 파트장');
    expect(p).not.toContain('Meeting attendees');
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

  it('adds the known-mishearings paragraph only with entries', () => {
    expect(buildTranscriptionPrompt({ ...base, misheard: [] }, 0)).not.toContain('Known mishearings');
    const p = buildTranscriptionPrompt(
      {
        ...base,
        misheard: [
          { right: 'R2P', wrong: ['알투피', '아르투피'] },
          { right: '베타플로우', wrong: ['베타 플로'] },
        ],
      },
      0,
    );
    expect(p).toContain(
      "Known mishearings from this user's earlier meetings (wrong form → real term). When the audio contains such a word, write the real term: " +
        '알투피 / 아르투피 → R2P; 베타 플로 → 베타플로우. Use them only where the audio really contains that term.',
    );
  });
});

describe('capTerms', () => {
  it('keeps order, dedupes case-insensitively and caps the term count', () => {
    expect(capTerms([['B', 'a'], ['A', 'c', ' ']], 3)).toEqual(['B', 'a', 'c']);
    expect(mergeTerms(Array.from({ length: 70 }, (_, i) => `t${i}`))).toHaveLength(60);
  });

  it('stops before the joined text would pass the char cap', () => {
    expect(capTerms([['aaaa', 'bbbb', 'cccc']], 10, 9)).toEqual(['aaaa']);
    expect(capTerms([['aaaa', 'bbbb', 'cccc']], 10, 10)).toEqual(['aaaa', 'bbbb']);
    expect(capTerms([['aaaa', 'bbbb', 'cccc']], 10, 15)).toEqual(['aaaa', 'bbbb']);
    expect(capTerms([['aaaa', 'bbbb', 'cccc']], 10, 16)).toEqual(['aaaa', 'bbbb', 'cccc']);
  });
});
