import { describe, expect, it } from 'vitest';
import { inspectAudio, releaseAudio } from '../../src/audio';
import { collectUnits, parseIdentityReply, reconcileSpeakers, relabelFromGroups } from '../../src/transcript/identity';
import type { IdentityUnit } from '../../src/transcript/identity';
import type { ChatRequest, LlmClient, SegmentPlan, SegmentTranscript } from '../../src/types';
import { buildMp4 } from '../audio/helpers';

const plan: SegmentPlan = {
  maxSegmentSeconds: 300,
  overlapSeconds: 8,
  items: [
    { index: 0, startSec: 0, endSec: 300, leadOverlapSec: 0, firstFrame: 0, lastFrame: 1000 },
    { index: 1, startSec: 300, endSec: 600, leadOverlapSec: 8, firstFrame: 900, lastFrame: 2000 },
  ],
};

const long = (n: number) => 'x'.repeat(n);
const u = (startSec: number, speaker: string, text: string) => ({ startSec, speaker, text });
const part = (index: number, utterances: ReturnType<typeof u>[]): SegmentTranscript => ({ index, utterances, rawText: '', model: 'm' });

// Segment 0: A speaks 10..60 and 100..140, B speaks 150..200. Segment 1 (offset 292): lead utterance at local 2 (global 294),
// then A at global 310..360, C at 400..450.
const parts: SegmentTranscript[] = [
  part(0, [
    u(10, '화자1', long(100)),
    u(60, '화자2', long(10)),
    u(100, '화자1', long(80)),
    u(140, '화자2', long(5)),
    u(150, '화자2', long(60)),
    u(200, '화자1', long(40)),
  ]),
  part(1, [
    u(2, '화자1', long(50)), // global 294: lead region
    u(18, '화자1', long(90)), // global 310
    u(68, '화자3', long(20)), // global 360
    u(108, '화자3', long(70)), // global 400
    u(158, '화자1', long(1)), // global 450
  ]),
];

describe('collectUnits', () => {
  it('builds one unit per (segment, label) with enough text, skips the lead region and short units', () => {
    const units = collectUnits(parts, plan);
    expect(units.map((x) => `${x.segment}:${x.label}`)).toEqual(['0:화자1', '0:화자2', '1:화자1', '1:화자3']);
    expect(units.map((x) => x.id)).toEqual(['U1', 'U2', 'U3', 'U4']);
    const seg1A = units.find((x) => x.segment === 1 && x.label === '화자1')!;
    expect(seg1A.chars).toBe(141);
    expect(seg1A.firstSec).toBe(310);
    for (const c of seg1A.clips) expect(c.startSec).toBeGreaterThanOrEqual(311);
  });

  it('cuts clips inside the utterance with a 1 s margin and caps their length', () => {
    const units = collectUnits(parts, plan, { clipSec: 8, maxClips: 2 });
    const a = units.find((x) => x.segment === 0 && x.label === '화자1')!;
    expect(a.clips).toHaveLength(2);
    const [c1, c2] = a.clips;
    expect(c1.startSec).toBe(11); // the longest utterance starts at 10
    expect(c1.endSec - c1.startSec).toBe(8);
    expect(c2.startSec).toBe(101);
    expect(a.clips.every((c) => c.endSec - c.startSec <= 8)).toBe(true);
  });

  it('prefers clips more than 30 s apart and respects maxClips and maxUnits', () => {
    const p = part(0, [u(10, '화자1', long(100)), u(25, '화자1', long(99)), u(100, '화자1', long(50))]);
    const [only] = collectUnits([p], plan, { maxClips: 2 });
    expect(only.clips.map((c) => c.startSec)).toEqual([11, 101]);
    expect(collectUnits([p], plan, { maxClips: 1 })[0].clips).toHaveLength(1);
    expect(collectUnits(parts, plan, { maxUnits: 2 })).toHaveLength(2);
  });

  it('leaves out units whose utterances are too short to clip', () => {
    const dense = Array.from({ length: 98 }, (_, i) => u(10 + i * 3, i % 2 ? '화자2' : '화자1', long(100)));
    const p = part(0, dense);
    // all gaps are under 5 s; the last utterance has 1 s left
    expect(collectUnits([p], plan)).toHaveLength(0);
  });
});

const unit = (id: string, segment: number, label: string, firstSec: number): IdentityUnit => ({ id, segment, label, chars: 100, firstSec, clips: [] });

describe('parseIdentityReply', () => {
  const units = [unit('U1', 0, '화자1', 0), unit('U2', 1, '화자1', 300), unit('U3', 1, '화자2', 310)];
  it('accepts fenced JSON and adds missing units as singletons', () => {
    const g = parseIdentityReply('```json\n{"groups":[{"units":["U1","U2"],"confident":true}]}\n```', units);
    expect(g).toEqual([
      { units: ['U1', 'U2'], confident: true },
      { units: ['U3'], confident: true },
    ]);
  });
  it('ignores unknown ids and keeps the first group of a duplicated unit', () => {
    const g = parseIdentityReply('{"groups":[{"units":["U1","U9"],"confident":true},{"units":["U1","U3"],"confident":true}]}', units);
    expect(g).toEqual([
      { units: ['U1'], confident: true },
      { units: ['U3'], confident: true },
      { units: ['U2'], confident: true },
    ]);
  });
  it('splits groups that are not confident and survives garbage', () => {
    const g = parseIdentityReply('{"groups":[{"units":["U1","U2"],"confident":false}]}', units);
    expect(g.map((x) => x.units)).toEqual([['U1'], ['U2'], ['U3']]);
    expect(parseIdentityReply('not json', units).map((x) => x.units)).toEqual([['U1'], ['U2'], ['U3']]);
  });
});

describe('relabelFromGroups', () => {
  const two = (a: string, b: string): SegmentTranscript[] => [
    part(0, [u(10, a, 'first'), u(20, '화자9', 'other')]),
    part(1, [u(2, b, 'lead'), u(30, b, 'second')]),
  ];
  const pu = (parts: SegmentTranscript[]) => collectUnits(parts, plan, { minUnitChars: 1, minClipSec: 0 });

  it('gives a later unit a fresh label when it shares a label with an earlier unit of another group (new voice, reused label)', () => {
    const ps = two('화자4', '화자4');
    const units = [unit('U1', 0, '화자4', 10), unit('U2', 1, '화자4', 330)];
    const r = relabelFromGroups(ps, units, [
      { units: ['U1'], confident: true },
      { units: ['U2'], confident: true },
    ]);
    expect(r.parts[0].utterances[0].speaker).toBe('화자4');
    expect(r.parts[1].utterances.map((x) => x.speaker)).toEqual(['화자10', '화자10']); // max label number in the job is 9
    expect(r.map).toEqual([{ unit: 'U2', segment: 1, from: '화자4', to: '화자10' }]);
    expect(ps[1].utterances[0].speaker).toBe('화자4'); // inputs untouched
  });

  it('unifies different labels of one group to the earliest label (split of one person)', () => {
    const ps = two('화자2', '화자5');
    const units = [unit('U1', 0, '화자2', 10), unit('U2', 1, '화자5', 330)];
    const r = relabelFromGroups(ps, units, [{ units: ['U2', 'U1'], confident: true }]);
    expect(r.parts[1].utterances.map((x) => x.speaker)).toEqual(['화자2', '화자2']);
    expect(r.parts[0].utterances[1].speaker).toBe('화자9'); // not part of any unit: untouched
  });

  it('is deterministic and independent of group order', () => {
    const ps = two('화자1', '화자1');
    const units = [unit('U1', 0, '화자1', 10), unit('U2', 1, '화자1', 330)];
    const g1 = [
      { units: ['U1'], confident: true },
      { units: ['U2'], confident: true },
    ];
    const a = relabelFromGroups(ps, units, g1);
    const b = relabelFromGroups(ps, units, [...g1].reverse());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(pu(ps).length).toBeGreaterThan(0);
  });
});

describe('reconcileSpeakers', () => {
  it('sends one request with labelled clips and relabels from the reply', async () => {
    const sizes = Array.from({ length: 30000 }, () => 200);
    const m = buildMp4({ frameSizes: sizes, sampleRate: 48000, channels: 1 });
    const source = { blob: m.blob, name: 'x.m4a', lastModified: 1 };
    const info = await inspectAudio(source);
    const calls: ChatRequest[] = [];
    const llm: LlmClient = {
      async chat(req) {
        calls.push(req);
        return { text: '{"groups":[{"units":["U1","U2","U3","U4"],"confident":true}]}' };
      },
    };
    const r = await reconcileSpeakers(llm, source, info, plan, parts, 'model-x');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('model-x');
    expect(calls[0].jsonSchema).toBeTruthy();
    const content = calls[0].messages[0].content as Array<{ type: string; text?: string }>;
    const audio = content.filter((c) => c.type === 'audio').length;
    expect(audio).toBe(r.units.reduce((n, x) => n + x.clips.length, 0));
    expect(content.some((c) => c.type === 'text' && /^Clip C1 — unit U1, part 1$/.test(c.text ?? ''))).toBe(true);
    // everything in one group: all units take the earliest label
    const labels = new Set(r.parts.flatMap((p) => p.utterances.filter((x) => x.speaker && x.text.length > 5).map((x) => x.speaker)));
    expect(labels.has('화자1')).toBe(true);
    releaseAudio(info);
  });

  it('propagates request failures so the caller can keep the original parts', async () => {
    const sizes = Array.from({ length: 30000 }, () => 200);
    const m = buildMp4({ frameSizes: sizes, sampleRate: 48000, channels: 1 });
    const source = { blob: m.blob, name: 'x.m4a', lastModified: 2 };
    const info = await inspectAudio(source);
    const llm: LlmClient = {
      async chat() {
        throw new Error('boom');
      },
    };
    await expect(reconcileSpeakers(llm, source, info, plan, parts, 'm')).rejects.toThrow('boom');
    releaseAudio(info);
  });

  it('does not request anything with fewer than two units', async () => {
    const llm: LlmClient = {
      async chat() {
        throw new Error('must not be called');
      },
    };
    const sizes = Array.from({ length: 3000 }, () => 200);
    const m = buildMp4({ frameSizes: sizes, sampleRate: 48000, channels: 1 });
    const source = { blob: m.blob, name: 'x.m4a', lastModified: 3 };
    const info = await inspectAudio(source);
    const r = await reconcileSpeakers(llm, source, info, plan, [part(0, [u(10, '화자1', long(100))])], 'm');
    expect(r.map).toEqual([]);
    releaseAudio(info);
  });
});
