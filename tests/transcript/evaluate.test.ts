import { describe, expect, it } from 'vitest';
import { evaluateRun, evaluateRuns, normalizeForEval, optimalAssignment, positionProfile } from '../../src/transcript/evaluate';
import { parseTranscriptLines } from '../../src/transcript';
import type { Utterance } from '../../src/types';

// Synthetic, generic content only.
const WORDS = 'alpha bravo cargo delta engine forest garden harbor island jungle kettle lantern meadow nectar orchard pepper quartz river saddle timber umbrella valley window yonder zephyr amber basket candle dragon ember falcon glacier hollow ivory jasmine knight lagoon marble nickel opal prairie quiver rocket summit thunder velvet willow'.split(' ');

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 3 speakers taking turns pseudo-randomly, one utterance every 12 s over `count` utterances. */
function makeRef(count = 50, seed = 7): Utterance[] {
  const r = rng(seed);
  const out: Utterance[] = [];
  let prev = 0;
  for (let k = 0; k < count; k++) {
    let sp = Math.floor(r() * 3);
    if (sp === prev && r() < 0.6) sp = (sp + 1) % 3;
    prev = sp;
    const n = 8 + Math.floor(r() * 6);
    const text = Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ') + '.';
    out.push({ startSec: k * 12, speaker: ['Ann', 'Ben', 'Cy'][sp], text });
  }
  return out;
}

const relabel = (u: Utterance[], f: (x: Utterance) => string): Utterance[] => u.map((x) => ({ ...x, speaker: f(x) }));
const LBL: Record<string, string> = { Ann: '화자1', Ben: '화자2', Cy: '화자3' };

describe('normalizeForEval', () => {
  it('strips punctuation and whitespace and case-folds', () => {
    expect(normalizeForEval('Hi,  There! 안녕 하세요.').join('')).toBe('hithere안녕하세요');
  });
});

describe('optimalAssignment', () => {
  it('finds the best one-to-one assignment, rectangular too', () => {
    expect(optimalAssignment([[5, 1], [4, 3]])).toEqual([0, 1]);
    expect(optimalAssignment([[1, 9, 2], [8, 1, 1]])).toEqual([1, 0]);
    expect(optimalAssignment([[3], [7]])).toEqual([-1, 0]);
  });
});

describe('evaluateRun', () => {
  const ref = makeRef();

  it('perfect match scores 1 everywhere and anonymises speakers', () => {
    const hyp = relabel(ref, (u) => LBL[u.speaker!]);
    const r = evaluateRun(ref, hyp, { segmentSeconds: 300 });
    expect(r.speakerAccuracy).toBe(1);
    expect(r.coverage).toBe(1);
    expect(r.precision).toBe(1);
    expect(r.omissions.all.omitted).toBe(0);
    expect(Object.keys(r.refSpeakerChars).sort()).toEqual(['R1', 'R2', 'R3']);
    expect(JSON.stringify(r)).not.toMatch(/Ann|Ben|Cy"/);
    expect(r.drift?.permutedSegments).toBe(0);
  });

  it('showNames keeps real names', () => {
    const r = evaluateRun(ref, relabel(ref, (u) => LBL[u.speaker!]), { showNames: true });
    expect(Object.keys(r.refSpeakerChars).sort()).toEqual(['Ann', 'Ben', 'Cy']);
  });

  it('recovers a permuted label numbering via the optimal mapping', () => {
    const perm: Record<string, string> = { Ann: '화자3', Ben: '화자1', Cy: '화자2' };
    const r = evaluateRun(ref, relabel(ref, (u) => perm[u.speaker!]));
    expect(r.speakerAccuracy).toBe(1);
    expect(r.mapping.unmappedHypLabels).toEqual([]);
    expect(new Set(Object.values(r.mapping.map)).size).toBe(3);
  });

  it('reports a speaker split into two labels', () => {
    const hyp = relabel(ref, (u) => (u.speaker === 'Ann' && u.startSec >= 300 ? '화자4' : LBL[u.speaker!]));
    const r = evaluateRun(ref, hyp);
    expect(r.speakerAccuracy).toBeLessThan(1);
    expect(r.speakerAccuracy).toBeGreaterThan(0.6);
    expect(r.mapping.unmappedHypLabels).toHaveLength(1);
    expect(r.splits).toHaveLength(1);
    expect(r.splits[0].labels.map((l) => l.label).sort()).toEqual(['화자1', '화자4']);
    expect(r.merges).toEqual([]);
  });

  it('reports two speakers merged into one label', () => {
    const r = evaluateRun(ref, relabel(ref, (u) => (u.speaker === 'Cy' ? '화자2' : LBL[u.speaker!])));
    expect(r.merges).toHaveLength(1);
    expect(r.merges[0].label).toBe('화자2');
  });

  it('counts omissions, separating short ones, and lowers coverage', () => {
    const withShort: Utterance[] = [...ref];
    withShort.splice(10, 0, { startSec: ref[10].startSec - 0.5, speaker: 'Cy', text: 'Yes.' });
    const hypFull = relabel(withShort, (u) => LBL[u.speaker!]);
    const ok = evaluateRun(withShort, hypFull);
    expect(ok.omissions.short.total).toBe(1);
    expect(ok.omissions.short.omitted).toBe(0);

    const hyp = hypFull.filter((u, k) => u.text !== 'Yes.' && ![20, 21, 22].includes(k));
    const r = evaluateRun(withShort, hyp);
    expect(r.omissions.short.omitted).toBe(1);
    expect(r.omissions.long.omitted).toBe(3);
    expect(r.omissions.utterances.omitted).toBe(4);
    expect(r.coverage).toBeLessThan(0.95);
    expect(r.precision).toBeGreaterThan(0.99);
  });

  it('duplication at an overlap lowers precision but not coverage', () => {
    const hyp = relabel(ref, (u) => LBL[u.speaker!]);
    const dup = [...hyp];
    // utterances around 300 s repeated, as when an overlap is not de-duplicated
    const at = hyp.findIndex((u) => u.startSec >= 300);
    dup.splice(at, 0, ...hyp.slice(at - 3, at).map((u) => ({ ...u })));
    const r = evaluateRun(ref, dup);
    expect(r.coverage).toBeGreaterThan(0.99);
    expect(r.precision).toBeLessThan(0.97);
    expect(r.speakerAccuracy).toBeGreaterThan(0.99);
  });

  it('detects label drift at a segment boundary and measures the boundary window', () => {
    // In the third segment only, the labels of Ann and Ben are exchanged.
    const longRef = makeRef(70);
    const hyp = relabel(longRef, (u) => {
      const base = LBL[u.speaker!];
      if (u.startSec < 600) return base;
      return u.speaker === 'Ann' ? '화자2' : u.speaker === 'Ben' ? '화자1' : base;
    });
    const r = evaluateRun(longRef, hyp, { segmentSeconds: 300, driftMinChars: 50 });
    expect(r.speakerAccuracy).toBeLessThan(0.9);
    expect(r.drift!.permutedSegments).toBe(1);
    const seg = r.drift!.segments[2];
    expect(seg.permuted.length).toBe(2);
    expect(r.drift!.segments[0].permuted).toEqual([]);
    expect(r.boundary!.boundaries).toEqual([300, 600]);
    expect(r.boundary!.boundary.refChars).toBeGreaterThan(0);
    expect(r.boundary!.interior.refChars).toBeGreaterThan(r.boundary!.boundary.refChars);
  });

  it('detects a new label for an existing person in a later segment', () => {
    const hyp = relabel(ref, (u) => (u.speaker === 'Ann' && u.startSec >= 300 ? '화자4' : LBL[u.speaker!]));
    const r = evaluateRun(ref, hyp, { segmentSeconds: 300, driftMinChars: 50 });
    expect(r.drift!.newLabelSegments).toBe(1);
    expect(r.drift!.segments[1].newLabelForExisting[0]).toMatchObject({ label: '화자4', earlierLabel: '화자1' });
  });

  it('does not match far-apart repeats (time band) and tolerates a timestamp offset within the band', () => {
    const hyp = relabel(ref, (u) => LBL[u.speaker!]).map((u) => ({ ...u, startSec: u.startSec + 15 }));
    const r = evaluateRun(ref, hyp, { bandSec: 60 });
    expect(r.coverage).toBeGreaterThan(0.99);
    const shifted = hyp.map((u) => ({ ...u, startSec: u.startSec + 400 }));
    expect(evaluateRun(ref, shifted, { bandSec: 60 }).coverage).toBeLessThan(0.2);
  });

  it('parses a header-style reference with unlabelled continuation lines', () => {
    const txt = 'Ann / 00:00\nfirst line here. second line here.\nBen / 00:10\nreply from ben.\n';
    const u = parseTranscriptLines(txt);
    expect(u.map((x) => x.speaker)).toEqual(['Ann', 'Ben']);
  });
});

describe('evaluateRuns', () => {
  const ref = makeRef();
  it('reports stability and pairwise agreement across runs', () => {
    const good = relabel(ref, (u) => LBL[u.speaker!]);
    const perm: Record<string, string> = { Ann: '화자2', Ben: '화자1', Cy: '화자3' };
    const permuted = relabel(ref, (u) => perm[u.speaker!]);
    const worse = relabel(ref, (u) => (u.speaker === 'Ann' && u.startSec >= 300 ? '화자4' : LBL[u.speaker!]));
    const m = evaluateRuns(ref, [good, permuted, worse], { segmentSeconds: 300 });
    expect(m.runs).toHaveLength(3);
    expect(m.stability.speakerAccuracy.max).toBe(1);
    expect(m.stability.speakerAccuracy.min).toBeLessThan(1);
    expect(m.stability.speakerAccuracy.stddev).toBeGreaterThan(0);
    expect(m.pairs).toHaveLength(3);
    const p01 = m.pairs.find((p) => p.a === 0 && p.b === 1)!;
    expect(p01.mappedAgreement).toBe(1);
    expect(p01.rawLabelAgreement).toBeLessThan(0.6);
    const p02 = m.pairs.find((p) => p.a === 0 && p.b === 2)!;
    expect(p02.mappedAgreement).toBeLessThan(1);
  });
});

describe('merged accuracy, label purity and explicit boundaries', () => {
  const ref = makeRef();

  it('two labels for one reference speaker: merged accuracy 100%, one-to-one below 100%', () => {
    // Ann is split over two labels by alternating utterances; the others keep one label each.
    let k = 0;
    const hyp = relabel(ref, (u) => (u.speaker === 'Ann' ? (k++ % 2 === 0 ? 'A1' : 'A2') : LBL[u.speaker!]));
    const r = evaluateRun(ref, hyp);
    expect(r.mergedSpeakerAccuracy).toBe(1);
    expect(r.speakerAccuracy).toBeLessThan(1);
    expect(Object.values(r.labelPurity).every((x) => x.purity === 1)).toBe(true);
    expect(r.minLabelPurity).toBe(1);
  });

  it('one label covering two reference speakers has purity below 1', () => {
    const hyp = relabel(ref, (u) => (u.speaker === 'Cy' ? LBL.Ben : LBL[u.speaker!]));
    const r = evaluateRun(ref, hyp);
    const p = r.labelPurity[LBL.Ben];
    expect(p.purity).toBeLessThan(1);
    expect(p.purity).toBeGreaterThan(0.4);
    expect(r.mergedSpeakerAccuracy).toBeLessThan(1);
    expect(r.minLabelPurity).toBeCloseTo(p.purity, 10);
  });

  it('macro accuracy over >=50-char speakers ignores a tiny speaker', () => {
    const tiny: Utterance[] = [...ref, { startSec: 700, speaker: 'Zed', text: 'ok yes.' }];
    const hyp = relabel(tiny, (u) => (u.speaker === 'Zed' ? 'x' : LBL[u.speaker!]));
    const r = evaluateRun(tiny, hyp);
    expect(r.macroSpeakerAccuracyMin50).toBe(1);
  });

  it('explicit boundaries override the multiples of the segment length', () => {
    const hyp = relabel(ref, (u) => LBL[u.speaker!]);
    const a = evaluateRun(ref, hyp, { segmentSeconds: 300 });
    expect(a.boundary?.boundaries).toEqual([300]);
    const b = evaluateRun(ref, hyp, { segmentSeconds: 300, boundaries: [200, 450] });
    expect(b.boundary?.boundaries).toEqual([200, 450]);
    expect(b.drift?.segments.map((x) => [x.fromSec, x.segment])).toEqual([[0, 0], [200, 1], [450, 2]]);
    const c = evaluateRun(ref, hyp, { boundaries: [250] });
    expect(c.boundary?.boundaries).toEqual([250]);
    expect(c.drift?.segments.length).toBe(2);
  });
});

describe('positionProfile', () => {
  it('shows a thin late part when the tail of a segment is dropped', () => {
    const ref = makeRef(50, 11); // 0..588 s
    const segs = [{ startSec: 0, endSec: 300 }, { startSec: 300, endSec: 600 }];
    const full = positionProfile(ref, ref, segs);
    expect(full.every((b) => b.coverage > 0.95)).toBe(true);
    // drop the last third of each segment
    const hyp = ref.filter((u) => u.startSec % 300 < 200);
    const p = positionProfile(ref, hyp, segs);
    expect(p[0].coverage).toBeGreaterThan(0.9);
    expect(p[2].coverage).toBeLessThan(0.1);
    expect(p[2].hypPerRef).toBeLessThan(0.1);
  });
});
