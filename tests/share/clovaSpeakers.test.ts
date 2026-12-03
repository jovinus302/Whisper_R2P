import { describe, expect, it } from 'vitest';
import {
  parseClovaExport,
  planClovaSpeakers,
  type ClovaSpeakerPlan,
  type PluginTimeline,
} from '../../src/share';

/** 40 characters: a ten second allowance. */
const T40 = '가나다라마바사아자차'.repeat(4);

const mmss = (sec: number): string => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

/** meta = `N분 M초` (recording length) or null for a blocks-only paste. */
function clova(meta: string | null, blocks: [string, number, string?][]): string {
  const head = meta === null ? '' : `주간 회의 샘플\n2026.11.30 월요일 오후 2:00 ・ ${meta}\n김하늘, 이준\n\n`;
  return head + blocks.map(([name, sec, text]) => `${name} ${mmss(sec)}\n${text ?? T40}`).join('\n\n') + '\n';
}

function plugin(
  rows: [number, string | null, string?][],
  o: { durationSec: number; gaps?: { startSec: number; endSec: number }[]; estimated?: boolean },
): PluginTimeline {
  return {
    utterances: rows.map(([startSec, speaker, text]) => ({ startSec, speaker, text: text ?? T40 })),
    gaps: o.gaps ?? [],
    durationSec: o.durationSec,
    durationEstimated: o.estimated ?? false,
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

describe('parseClovaExport', () => {
  const full = [
    '﻿주간 회의 샘플',
    '2026.11.30 월요일 오후 2:00 ・ 12분 34초',
    '김하늘, 이준',
    '',
    '김하늘 00:05',
    '첫 발언입니다 안건을 시작합니다.',
    '',
    '이준 05:30',
    '두 번째 발언입니다.',
    '',
    '김하늘 12:00',
    '마지막 발언입니다.',
    '',
    'clovanote.naver.com',
  ].join('\n');

  it('reads a full export (BOM, header, footer)', () => {
    const c = parseClovaExport(full);
    expect(c.title).toBe('주간 회의 샘플');
    expect(c.date).toBe('2026-11-30');
    expect(c.durationSec).toBe(754);
    expect(c.timed).toBe(true);
    expect(c.names).toEqual(['김하늘', '이준']);
    expect(c.turns.map((x) => x.startSec)).toEqual([5, 330, 720]);
    expect(c.turns[2].chars).toBe(Array.from('마지막 발언입니다.').length);
    expect(c.warnings).toEqual([]);
  });

  it('reads hours and seconds-only durations', () => {
    const meta = (d: string): string => `제목\n2026.11.30 월요일 오전 9:00 ・ ${d}\n\n김하늘 00:05\n내용입니다.`;
    expect(parseClovaExport(meta('1시간 2분 3초')).durationSec).toBe(3723);
    expect(parseClovaExport(meta('45초')).durationSec).toBe(45);
  });

  it('does not read a title that ends in a time as a turn', () => {
    const c = parseClovaExport(
      '주간 회의 10:30\n2026.11.30 월요일 오후 2:00 ・ 3분 0초\n\n김하늘 00:05\n안녕하세요 여러분.\n\n이준 01:00\n네 안녕하세요.',
    );
    expect(c.title).toBe('주간 회의 10:30');
    expect(c.turns).toHaveLength(2);
    expect(c.names).toEqual(['김하늘', '이준']);
  });

  it('gives the same result for CRLF input', () => {
    expect(parseClovaExport(full.replace(/\n/g, '\r\n'))).toEqual(parseClovaExport(full));
  });

  it('accepts blocks without a header', () => {
    const c = parseClovaExport('김하늘 00:05\n안녕하세요 여러분.\n\n이준 01:00\n네 안녕하세요.');
    expect([c.title, c.date, c.durationSec]).toEqual([null, null, null]);
    expect(c.turns.map((x) => x.speaker)).toEqual(['김하늘', '이준']);
  });

  it('treats generic Clova labels as unnamed', () => {
    const c = parseClovaExport('참석자 1 00:05\n안녕하세요 여러분.\n\n김하늘 01:00\n네 안녕하세요.');
    expect(c.turns[0]).toMatchObject({ speaker: null, key: '참석자 1' });
    expect(c.unnamed).toEqual(['참석자 1']);
    expect(c.names).toEqual(['김하늘']);
  });

  it('marks colon-only, plain and empty input as untimed', () => {
    for (const s of ['김하늘: 안녕하세요 여러분\n이준: 네 안녕하세요', '그냥 일반 텍스트입니다.', '']) {
      const c = parseClovaExport(s);
      expect(c.timed).toBe(false);
      expect(c.turns).toEqual([]);
    }
  });
});

describe('planClovaSpeakers', () => {
  const four = (labels: [string, string, string, string], names: [string, string, string, string]) => ({
    t: plugin(
      [
        [0, labels[0]],
        [60, labels[1]],
        [120, labels[2]],
        [180, labels[3]],
      ],
      { durationSec: 240 },
    ),
    text: clova('4분 0초', [
      [names[0], 0],
      [names[1], 60],
      [names[2], 120],
      [names[3], 180],
    ]),
  });

  it('renames whole labels on an exact alignment', () => {
    const { t, text } = four(['화자1', '화자2', '화자1', '화자2'], ['김하늘', '이준', '김하늘', '이준']);
    const p = ok(t, text);
    expect(p.rename).toEqual({ 화자1: '김하늘', 화자2: '이준' });
    expect(p.blocks.map((b) => b.kind)).toEqual(['clear', 'clear', 'clear', 'clear']);
    expect(p.changed).toEqual([0, 1, 2, 3]);
    expect(p.finalSpeakers).toEqual(['김하늘', '이준', '김하늘', '이준']);
    expect(p.offsetSec).toBe(0);
    expect(p.speakers).toEqual(['김하늘', '이준']);
  });

  it('does not rename a label that splits 70/30 and marks it dissolved', () => {
    const rows: [number, string][] = Array.from({ length: 10 }, (_, i) => [i * 10, '화자1']);
    const t = plugin(rows, { durationSec: 100 });
    const p = ok(
      t,
      clova('1분 40초', [
        ['김하늘', 0],
        ['이준', 70],
      ]),
    );
    expect(p.rename).toEqual({});
    expect(p.finalSpeakers).toEqual([...Array(7).fill('김하늘'), ...Array(3).fill('이준')]);
    const l = p.labels.find((x) => x.label === '화자1')!;
    expect(l.dissolved).toBe(true);
    expect(l.rename).toBeNull();
    expect(l.split).toEqual([
      { name: '김하늘', blocks: 7 },
      { name: '이준', blocks: 3 },
    ]);
  });

  it('renames a 95/5 label and gives the odd block its own speaker', () => {
    const rows: [number, string][] = Array.from({ length: 20 }, (_, i) => [i * 10, '화자1']);
    const p = ok(
      plugin(rows, { durationSec: 200 }),
      clova('3분 20초', [
        ['김하늘', 0],
        ['이준', 190],
      ]),
    );
    expect(p.rename).toEqual({ 화자1: '김하늘' });
    expect(p.finalSpeakers).toEqual([...Array(19).fill('김하늘'), '이준']);
    expect(p.labels[0].dissolved).toBe(false);
  });

  /** Eight aligned 60 s blocks; the first one is split between 김하늘 and 이준 at `splitAt` (the rest keep offset 0 best). */
  function splitFirst(splitAt: number): ClovaSpeakerPlan {
    const rows: [number, string][] = Array.from({ length: 8 }, (_, i) => [i * 60, '화자1']);
    const turns: [string, number][] = [
      ['김하늘', 0],
      ['이준', splitAt],
    ];
    for (let i = 1; i < 8; i++) turns.push([i % 2 === 1 ? '김하늘' : '이준', i * 60]);
    return ok(plugin(rows, { durationSec: 480 }), clova('8분 0초', turns));
  }

  it('calls a 70/30 block mixed and gives it the majority speaker', () => {
    const p = splitFirst(42);
    expect(p.offsetSec).toBe(0);
    expect(p.blocks[0]).toMatchObject({ kind: 'mixed', to: '김하늘' });
    expect(p.blocks[0].share).toBeCloseTo(0.7, 5);
  });

  it('calls a near-even block ambiguous and keeps the larger side', () => {
    const p = splitFirst(31);
    expect(p.offsetSec).toBe(0);
    expect(p.blocks[0]).toMatchObject({ kind: 'ambiguous', to: '김하늘' });
  });

  it('keeps a block that no Clova turn overlaps, and follows the label rename', () => {
    const p = ok(
      plugin(
        [
          [0, '화자1'],
          [60, '화자1'],
          [120, '화자2'],
        ],
        { durationSec: 130 },
      ),
      clova('2분 10초', [
        ['김하늘', 60],
        ['이준', 120],
      ]),
    );
    expect(p.blocks[0]).toMatchObject({ kind: 'none', to: null });
    expect(p.rename).toEqual({ 화자1: '김하늘', 화자2: '이준' });
    expect(p.finalSpeakers[0]).toBe('김하늘');
  });

  it('keeps the stored speaker when Clova itself has no name there', () => {
    const p = ok(
      plugin(
        [
          [0, '화자1'],
          [60, '화자2'],
          [120, '화자1'],
        ],
        { durationSec: 130 },
      ),
      clova('2분 10초', [
        ['김하늘', 0],
        ['참석자 1', 60],
        ['김하늘', 120],
      ]),
    );
    expect(p.blocks[1]).toMatchObject({ kind: 'unnamed', to: null });
    expect(p.finalSpeakers[1]).toBe('화자2');
    expect(p.rename['화자2']).toBeUndefined();
  });

  it('does not count a transcription gap as speech of the block before it', () => {
    const p = ok(
      plugin(
        [
          [0, '화자1'],
          [100, '화자2'],
        ],
        { durationSec: 110, gaps: [{ startSec: 30, endSec: 100 }] },
      ),
      clova('1분 50초', [
        ['김하늘', 0],
        ['이준', 30],
        ['최나래', 100],
      ]),
    );
    expect(p.blocks[0]).toMatchObject({ kind: 'clear', to: '김하늘' });
    expect(p.finalSpeakers).toEqual(['김하늘', '최나래']);
  });

  it('finds a constant offset and gives the same result as the aligned case', () => {
    const { t, text } = four(['화자1', '화자2', '화자1', '화자2'], ['김하늘', '이준', '김하늘', '이준']);
    const shifted = clova('4분 0초', [
      ['김하늘', 7],
      ['이준', 67],
      ['김하늘', 127],
      ['이준', 187],
    ]);
    const p = ok(t, shifted);
    expect(p.offsetSec).toBe(-7);
    expect(p.finalSpeakers).toEqual(ok(t, text).finalSpeakers);
    expect(p.rename).toEqual({ 화자1: '김하늘', 화자2: '이준' });
  });

  it('keeps offset 0 when purity is flat', () => {
    const p = ok(
      plugin(
        [
          [0, '화자1'],
          [60, '화자2'],
        ],
        { durationSec: 70 },
      ),
      clova('1분 10초', [['김하늘', 0]]),
    );
    expect(p.offsetSec).toBe(0);
  });

  it('refuses a different recording length, unless the length is only an estimate', () => {
    const rows: [number, string][] = [
      [0, '화자1'],
      [900, '화자2'],
      [1700, '화자1'],
    ];
    const text = clova('25분 0초', [
      ['김하늘', 0],
      ['이준', 900],
      ['김하늘', 1650],
    ]);
    expect(fail(plugin(rows, { durationSec: 1800 }), text)).toContain('녹음 길이가 다릅니다');
    const p = ok(plugin(rows, { durationSec: 1800, estimated: true }), text);
    expect(p.finalSpeakers[1]).toBe('이준');
  });

  it('refuses when the last utterance is far away in time', () => {
    const t = plugin(
      [
        [0, '화자1'],
        [60, '화자2'],
        [120, '화자1'],
      ],
      { durationSec: 130 },
    );
    const text = clova(null, [
      ['김하늘', 0],
      ['이준', 60],
      ['김하늘', 600],
    ]);
    expect(fail(t, text)).toContain('발언 시간대가 맞지 않습니다');
  });

  it('refuses with a clear message for an empty transcript, an untimed paste and no named speaker', () => {
    const named = clova(null, [['김하늘', 0]]);
    expect(fail(plugin([], { durationSec: 0 }), named)).toBe('전사 내용이 없습니다.');
    const t = plugin([[0, '화자1']], { durationSec: 10 });
    expect(fail(t, '그냥 일반 텍스트입니다.')).toContain('클로바 노트 형식');
    expect(fail(t, clova(null, [['참석자 1', 0], ['참석자 2', 30]]))).toContain('이름이 지정된 화자가 없습니다');
  });

  it('swaps two names', () => {
    const { t, text } = four(['김하늘', '이준', '김하늘', '이준'], ['이준', '김하늘', '이준', '김하늘']);
    expect(ok(t, text).rename).toEqual({ 김하늘: '이준', 이준: '김하늘' });
  });

  it('merges two labels into one name', () => {
    const t = plugin(
      [
        [0, '화자1'],
        [60, '화자2'],
        [120, '화자3'],
      ],
      { durationSec: 130 },
    );
    const p = ok(
      t,
      clova('2분 10초', [
        ['김하늘', 0],
        ['이준', 60],
        ['김하늘', 120],
      ]),
    );
    expect(p.rename).toEqual({ 화자1: '김하늘', 화자2: '이준', 화자3: '김하늘' });
  });

  it('makes no entry and no change when the stored name is already right', () => {
    const { t, text } = four(['김하늘', '이준', '김하늘', '이준'], ['김하늘', '이준', '김하늘', '이준']);
    const p = ok(t, text);
    expect(p.rename).toEqual({});
    expect(p.changed).toEqual([]);
  });

  it('names blocks without a stored speaker but never renames them', () => {
    const t = plugin(
      [
        [0, null],
        [60, null],
      ],
      { durationSec: 70 },
    );
    const p = ok(
      t,
      clova('1분 10초', [
        ['김하늘', 0],
        ['이준', 60],
      ]),
    );
    expect(p.finalSpeakers).toEqual(['김하늘', '이준']);
    expect(p.rename).toEqual({});
    expect(p.labels[0]).toMatchObject({ label: null, dissolved: false });
  });

  it('does not rename a label whose one long block holds three people', () => {
    const t = plugin(
      [
        [0, '화자1'],
        [300, '화자1'],
      ],
      { durationSec: 310 },
    );
    const p = ok(
      t,
      clova('5분 10초', [
        ['김하늘', 0],
        ['이준', 100],
        ['박서준', 200],
        ['김하늘', 300],
      ]),
    );
    expect(p.rename).toEqual({});
    expect(p.blocks[0].to).toBe('김하늘');
    expect(p.mixedRatio).toBeGreaterThan(0.4);
  });

  it('is deterministic and lists speakers by first appearance', () => {
    const { t, text } = four(['화자1', '화자2', '화자1', '화자2'], ['최나래', '박서준', '최나래', '박서준']);
    const a = ok(t, text);
    expect(ok(t, text)).toEqual(a);
    expect(a.speakers).toEqual(['최나래', '박서준']);
  });
});
