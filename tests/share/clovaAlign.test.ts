import { describe, expect, it } from 'vitest';
import {
  alignByText,
  parseClovaExport,
  planClovaSpeakers,
  type ClovaSpeakerPlan,
  type PluginTimeline,
  type TimedText,
} from '../../src/share';

/** Deterministic syllable generator: trigrams of its output are practically unique. */
function syl(seed: number, n: number): string {
  let x = seed >>> 0;
  let s = '';
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    s += String.fromCharCode(0xac00 + (x % 11172));
    if (i % 5 === 4) s += ' ';
  }
  return s;
}

/** Replaces syllables [lo, hi) of a generated text with others (spaces are dropped). */
function damage(text: string, lo: number, hi: number, seed: number): string {
  const letters = Array.from(text.replace(/ /g, ''));
  const other = Array.from(syl(seed, hi - lo).replace(/ /g, ''));
  for (let k = lo; k < hi; k++) letters[k] = other[k - lo];
  return letters.join('');
}

const NAMES = ['김하늘', '김하늘', '이준', '박서연', '박서연', '이준'];
const mmss = (sec: number): string => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

interface Turn {
  name: string;
  sec: number;
  text: string;
}

/** Clova turns every 10 s from 100 s; text syl(100 + j, 40). */
function script(n: number): Turn[] {
  return Array.from({ length: n }, (_, j) => ({ name: NAMES[j % NAMES.length], sec: 100 + 10 * j, text: syl(100 + j, 40) }));
}

function clovaText(turns: Turn[], durSec: number): string {
  const head = `주간 회의 샘플\n2026.11.30 월요일 오후 2:00 ・ ${Math.floor(durSec / 60)}분 ${durSec % 60}초\n김하늘, 이준, 박서연\n\n`;
  return head + turns.map((t) => `${t.name} ${mmss(t.sec)}\n${t.text}`).join('\n\n') + '\n';
}

function pluginOf(rows: { sec: number; speaker: string | null; text: string }[], durationSec: number): PluginTimeline {
  return {
    utterances: rows.map((r) => ({ startSec: r.sec, speaker: r.speaker, text: r.text })),
    gaps: [],
    durationSec,
    durationEstimated: false,
  };
}

function ok(t: PluginTimeline, text: string): ClovaSpeakerPlan {
  const r = planClovaSpeakers(t, parseClovaExport(text));
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

function fail(t: PluginTimeline, text: string): string {
  const r = planClovaSpeakers(t, parseClovaExport(text));
  if (r.ok) throw new Error('expected a refusal');
  return r.reason;
}

const DUR = 400;
const same = (turns: Turn[], over: (j: number) => Partial<{ sec: number; speaker: string | null; text: string }> = () => ({})) =>
  turns.map((t, j) => ({ sec: t.sec, speaker: '화자 1' as string | null, text: t.text, ...over(j) }));

describe('text-anchored placement', () => {
  it('places blocks by their text when the plugin timestamps drift', () => {
    const turns = script(30);
    const drift = [-3, -8, -14, -20, -27, -35, -42, -50, -44, -38, -30, -22, -15, -12, -12, -18, -25, -33, -41, -47, -50, -45, -40, -33, -26, -19, -13, -8, -5, -3];
    const t = pluginOf(same(turns, (j) => ({ sec: turns[j].sec + drift[j] })), DUR);
    const plan = ok(t, clovaText(turns, DUR));
    expect(plan.byText).toBe(30);
    expect(plan.byTime).toBe(0);
    expect(plan.blocks.map((b) => b.via)).toEqual(Array(30).fill('text'));
    expect(plan.finalSpeakers).toEqual(turns.map((x) => x.name));
    expect(plan.drift).toEqual({ min: -50, max: -3 });
    plan.blocks.forEach((b, j) => expect(Math.abs(b.offsetSec - drift[j])).toBeLessThan(1));
    // one global offset could not have produced these names
    const wrongByTime = turns.filter((x, j) => {
      const clovaTime = turns[j].sec + drift[j] + 5 - plan.offsetSec;
      const k = Math.min(29, Math.max(0, Math.floor((clovaTime - 100) / 10)));
      return turns[k].name !== x.name;
    });
    expect(wrongByTime.length).toBeGreaterThan(0);
  });

  it('keeps text matches at ~20 % damaged wording and falls back to time at ~60 %', () => {
    const turns = script(30);
    const light = ok(pluginOf(same(turns, (j) => ({ text: damage(turns[j].text, 10, 18, 7000 + j) })), DUR), clovaText(turns, DUR));
    expect(light.byText).toBe(30);
    expect(light.finalSpeakers).toEqual(turns.map((x) => x.name));

    const heavy = ok(
      pluginOf(same(turns, (j) => (j % 3 === 1 ? { text: damage(turns[j].text, 8, 32, 9000 + j) } : {})), DUR),
      clovaText(turns, DUR),
    );
    expect(heavy.blocks.map((b) => b.via)).toEqual(turns.map((_, j) => (j % 3 === 1 ? 'time' : 'text')));
    expect(heavy.byTime).toBe(10);
    expect(heavy.finalSpeakers).toEqual(turns.map((x) => x.name)); // interpolated offset 0 is right here
  });

  it('interpolates the offset of a block without a text match between its text-matched neighbours', () => {
    const turns: Turn[] = [
      { name: '김하늘', sec: 100, text: syl(1, 40) },
      { name: '이준', sec: 110, text: syl(2, 40) },
      { name: '박서연', sec: 120, text: syl(3, 40) },
    ];
    const t = pluginOf(
      [
        { sec: 80, speaker: '화자 1', text: turns[0].text },
        { sec: 85, speaker: '화자 1', text: syl(999, 40) },
        { sec: 90, speaker: '화자 1', text: turns[2].text },
      ],
      130,
    );
    const plan = ok(t, clovaText(turns, 130));
    expect(plan.blocks.map((b) => b.via)).toEqual(['text', 'time', 'text']);
    expect(plan.blocks[1].offsetSec).toBeCloseTo(-25, 0); // text offsets are -20.125 and -30.125
    expect(plan.blocks[1].final).toBe('이준');
    expect(plan.finalSpeakers).toEqual(['김하늘', '이준', '박서연']);
  });

  it('splits a block over the Clova turns its text came from', () => {
    const a = syl(11, 28);
    const b = syl(12, 12);
    const run = (la: number, lb: number) => {
      const turns: Turn[] = [
        { name: '김하늘', sec: 100, text: syl(11, la) },
        { name: '이준', sec: 110, text: syl(12, lb) },
      ];
      const t = pluginOf([{ sec: 100, speaker: '화자 1', text: turns[0].text + ' ' + turns[1].text }], 120);
      return ok(t, clovaText(turns, 120)).blocks[0];
    };
    expect(a.length + b.length).toBeGreaterThan(0);
    const mixed = run(28, 12);
    expect(mixed.via).toBe('text');
    expect(mixed.kind).toBe('mixed');
    expect(mixed.to).toBe('김하늘');
    const tie = run(20, 20);
    expect(tie.kind).toBe('ambiguous');
    expect(tie.to).toBe('김하늘');
  });

  it('keeps anchors in order: a repeated text matches the copy near its own time', () => {
    const turns = script(40);
    const texts = turns.map((x) => x.text);
    texts[35] = texts[2]; // the same words said again 330 s later
    const items = (xs: string[]): TimedText[] => xs.map((text, j) => ({ start: 100 + 10 * j, end: 110 + 10 * j, text }));
    for (const window of [120, Infinity]) {
      const al = alignByText(items(texts), items(texts), window);
      expect(al.clovaTurnAt[al.matches[2]!.cLo]).toBe(2);
      expect(al.clovaTurnAt[al.matches[35]!.cLo]).toBe(35);
      expect(al.matches.filter((m) => m !== null)).toHaveLength(40);
    }
  });

  it('refuses a plugin text that does not match the Clova note, but not a repetitive one', () => {
    const turns = script(30);
    const other = pluginOf(same(turns, (j) => ({ text: syl(5000 + j, 40) })), DUR);
    expect(fail(other, clovaText(turns, DUR))).toMatch(/^내용이 클로바 노트와 거의 맞지 않습니다 \(문장이 맞는 블록 0\/30개\)/);
    // identical short texts on both sides: too few distinct trigrams to judge, behaves as pure time matching
    const rep = '가나다라마바사아자차'.repeat(4);
    const reps = turns.map((x) => ({ ...x, text: rep }));
    const plan = ok(pluginOf(same(reps), DUR), clovaText(reps, DUR));
    expect(plan.byText).toBe(0);
    expect(plan.finalSpeakers).toEqual(turns.map((x) => x.name));
  });

  it('words a length mismatch differently when the content is unrelated', () => {
    const turns = script(30);
    const unrelated = pluginOf(same(turns, (j) => ({ text: syl(5000 + j, 40) })), 600);
    expect(fail(unrelated, clovaText(turns, DUR))).toContain('다른 회의의 클로바 노트로 보입니다');
    const sameContent = pluginOf(same(turns), 600);
    expect(fail(sameContent, clovaText(turns, DUR))).toContain('녹음 길이가 다릅니다');
  });

  it('never text-matches short blocks and counts only the longer ones as eligible', () => {
    const turns = script(30);
    const t = pluginOf(same(turns, (j) => (j % 5 === 0 ? { text: j % 10 === 0 ? '네' : '맞아요' } : {})), DUR);
    const plan = ok(t, clovaText(turns, DUR));
    expect(plan.eligible).toBe(24);
    expect(plan.byText).toBe(24);
    plan.blocks.forEach((b, j) => expect(b.via).toBe(j % 5 === 0 ? 'time' : 'text'));
    expect(plan.finalSpeakers).toEqual(turns.map((x) => x.name));
  });

  it('corrects only the wrong blocks on a re-run and is idempotent', () => {
    const turns = script(30);
    const stored = turns.map((x) => x.name as string | null);
    stored[4] = '이준';
    stored[10] = '김하늘';
    const clova = clovaText(turns, DUR);
    const plan = ok(pluginOf(same(turns, (j) => ({ speaker: stored[j] })), DUR), clova);
    expect(plan.changed).toEqual([4, 10]);
    expect(plan.rename).toEqual({});
    const again = ok(pluginOf(same(turns, (j) => ({ speaker: plan.finalSpeakers[j] })), DUR), clova);
    expect(again.changed).toEqual([]);
  });

  it('is deterministic', () => {
    const turns = script(30);
    const t = pluginOf(same(turns, (j) => ({ sec: turns[j].sec - (j % 7) * 3 })), DUR);
    const text = clovaText(turns, DUR);
    expect(ok(t, text)).toEqual(ok(t, text));
    const items = (xs: Turn[], d: number): TimedText[] => xs.map((x, j) => ({ start: x.sec - d, end: x.sec + 10 - d, text: x.text }));
    expect(alignByText(items(turns, 5), items(turns, 0), 120)).toEqual(alignByText(items(turns, 5), items(turns, 0), 120));
  });
});
