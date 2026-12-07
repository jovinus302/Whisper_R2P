import { describe, expect, it } from 'vitest';
import type { Transcript } from '../../src/types';
import { distinctSpeakers, genericSpeakerLabels, summaryNeedsNames } from '../../src/vault';

function t(...speakers: (string | null)[]): Transcript {
  return { utterances: speakers.map((s, i) => ({ startSec: i * 10, speaker: s, text: `발언 ${i}` })), durationSec: 100, model: 'm', source: 'import', gaps: [] };
}

describe('speaker labels', () => {
  it('lists distinct and generic speakers in order of appearance, without null', () => {
    const x = t('화자1', null, '김하나', '화자1', '화자3', 'Speaker 2', '참석자 1');
    expect(distinctSpeakers(x)).toEqual(['화자1', '김하나', '화자3', 'Speaker 2', '참석자 1']);
    expect(genericSpeakerLabels(x)).toEqual(['화자1', '화자3', 'Speaker 2', '참석자 1']);
  });

  it('needs names only with 2+ speakers and at least one generic label', () => {
    expect(summaryNeedsNames(t('화자1', '화자1'))).toBe(false);
    expect(summaryNeedsNames(t('화자1', null))).toBe(false);
    expect(summaryNeedsNames(t('김하나', '이두리'))).toBe(false);
    expect(summaryNeedsNames(t('화자1', '화자2'))).toBe(true);
    expect(summaryNeedsNames(t('김하나', '화자2'))).toBe(true);
    expect(summaryNeedsNames(t('참석자 1', '참석자 2'))).toBe(true);
    expect(summaryNeedsNames(t('Speaker 1', 'Speaker 2'))).toBe(true);
    expect(summaryNeedsNames(t())).toBe(false);
  });
});
