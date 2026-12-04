import { describe, expect, it } from 'vitest';
import { DEFAULT_KINDS } from '../../src/kinds/model';
import { kindEvidence, kindEvidenceFromNames, nameHasKeyword, ruleKind } from '../../src/kinds/rules';
import type { Transcript } from '../../src/types';

const tr = (speakers: (string | null)[]): Transcript => ({
  utterances: speakers.map((speaker, i) => ({ startSec: i * 10, speaker, text: '내용' })),
  durationSec: 100,
  model: 'm',
  source: 'gateway',
  gaps: [],
});
const run = (speakers: (string | null)[], attendees: string[] = [], me: string[] = []) =>
  ruleKind(DEFAULT_KINDS, kindEvidence(tr(speakers), attendees), me);

describe('nameHasKeyword', () => {
  it('matches a title token and a suffixed title, not a short stem', () => {
    expect(nameHasKeyword('김가람 팀장', '팀장')).toBe(true);
    expect(nameHasKeyword('김가람 팀장님', '팀장')).toBe(true);
    expect(nameHasKeyword('스크럼마스터', '마스터')).toBe(true);
    expect(nameHasKeyword('팀장', '팀장')).toBe(true);
    expect(nameHasKeyword('이나래', '팀장')).toBe(false);
  });
  it('a keyword with whitespace is a whole name', () => {
    expect(nameHasKeyword('김 가람', '김 가람')).toBe(true);
    expect(nameHasKeyword('김 가람 팀장', '김 가람')).toBe(false);
  });
});

describe('ruleKind', () => {
  it('팀장 and 파트장 speakers: the earlier kind in the list wins, high confidence', () => {
    const d = run(['김가람 팀장', '이나래 파트장']);
    expect(d.kind).toBe('팀장 리뷰');
    expect(d.method).toBe('rule');
    expect(d.confidence).toBe('high');
  });
  it('상무 only gives 그룹장 리뷰', () => {
    expect(run(['박다온 상무', '이나래']).kind).toBe('그룹장 리뷰');
  });
  it('plain names only fall back to 내부회의', () => {
    const d = run(['김가람', '이나래']);
    expect(d.kind).toBe('내부회의');
    expect(d.method).toBe('fallback-rule');
  });
  it('an attendee-only match is medium', () => {
    const d = run(['이나래'], ['최라온 팀장']);
    expect(d.kind).toBe('팀장 리뷰');
    expect(d.confidence).toBe('medium');
  });
  it('the vault owner title is ignored', () => {
    expect(run(['홍길순 팀장', '이나래'], [], ['홍길순']).kind).toBe('내부회의');
  });
  it('speaker labels leave the fallback undecided', () => {
    expect(run(['화자1', '김가람']).kind).toBeNull();
    expect(run(['화자1', '화자2']).kind).toBeNull();
    expect(run(['김가람', null]).kind).toBeNull();
  });
  it('a title still wins over unlabeled speakers', () => {
    expect(run(['화자1', '김가람 팀장']).kind).toBe('팀장 리뷰');
  });
  it('an empty list decides nothing', () => {
    expect(ruleKind([], kindEvidence(tr(['김가람 팀장']), []), []).kind).toBeNull();
  });
});

describe('kindEvidenceFromNames', () => {
  it('splits labels from names', () => {
    const e = kindEvidenceFromNames(['김가람', '화자1'], ['이나래', '화자2']);
    expect(e.speakers).toEqual(['김가람']);
    expect(e.attendees).toEqual(['이나래']);
    expect(e.unlabeled).toBe(2);
  });
});
