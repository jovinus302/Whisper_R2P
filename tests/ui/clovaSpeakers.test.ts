import { describe, expect, it } from 'vitest';
import type { ClovaSpeakerApplyResult, ClovaSpeakerPreview } from '../../src/app';
import type { BlockMatch, ClovaSpeakerPlan } from '../../src/share';
import { clovaPreviewView, clovaResultNotice } from '../../src/ui/logic/clovaSpeakers';

function block(i: number, over: Partial<BlockMatch> = {}): BlockMatch {
  return {
    index: i,
    startSec: i * 60,
    from: '화자 1',
    to: '김하늘',
    kind: 'clear',
    share: 1,
    seconds: 60,
    winnerSec: 60,
    coveredSec: 60,
    byName: { 김하늘: 60 },
    final: '김하늘',
    via: 'text',
    offsetSec: 0,
    textScore: 1,
    ...over,
  };
}

function plan(over: Partial<ClovaSpeakerPlan> = {}): ClovaSpeakerPlan {
  return {
    offsetSec: 0,
    blocks: [block(0), block(1)],
    finalSpeakers: ['김하늘', '김하늘'],
    changed: [0, 1],
    rename: { '화자 1': '김하늘' },
    labels: [{ label: '화자 1', blocks: 2, rename: '김하늘', split: [{ name: '김하늘', blocks: 2 }], dissolved: false }],
    counts: { clear: 2, mixed: 0, ambiguous: 0, none: 0, unnamed: 0 },
    speakers: ['김하늘'],
    mixedRatio: 0,
    warnings: [],
    byText: 0,
    byTime: 0,
    eligible: 0,
    drift: null,
    ...over,
  };
}

function preview(over: Partial<ClovaSpeakerPreview> = {}, p: Partial<ClovaSpeakerPlan> = {}): ClovaSpeakerPreview {
  return {
    meetingPath: 'm.md',
    transcriptPath: 't.md',
    transcriptText: '',
    plan: plan(p),
    attendeesBefore: [],
    attendeesAfter: ['김하늘'],
    attendeesChange: false,
    reviewed: false,
    dateMismatch: null,
    weak: [],
    ...over,
  };
}

describe('clovaPreviewView', () => {
  it('words the headline for the three situations and sets canApply', () => {
    expect(clovaPreviewView(preview()).headline).toBe('발언 블록 2개 중 2개의 화자를 바꿉니다.');
    const attendeesOnly = clovaPreviewView(preview({ attendeesChange: true }, { changed: [] }));
    expect(attendeesOnly.headline).toBe('발언 블록의 화자는 이미 같습니다. 참석자 목록만 바꿉니다.');
    expect(attendeesOnly.canApply).toBe(true);
    const nothing = clovaPreviewView(preview({}, { changed: [] }));
    expect(nothing.headline).toBe('바꿀 것이 없습니다. 이미 클로바 노트와 같습니다.');
    expect(nothing.canApply).toBe(false);
  });

  it('describes whole renames, unchanged labels and block-wise splits', () => {
    const v = clovaPreviewView(
      preview(
        {},
        {
          labels: [
            { label: '화자 1', blocks: 4, rename: '김하늘', split: [{ name: '김하늘', blocks: 4 }], dissolved: false },
            { label: '이준', blocks: 3, rename: null, split: [{ name: '이준', blocks: 3 }], dissolved: false },
            {
              label: '화자 2',
              blocks: 5,
              rename: null,
              split: [
                { name: '박서준', blocks: 3 },
                { name: '최나래', blocks: 2 },
              ],
              dissolved: true,
            },
            { label: null, blocks: 1, rename: null, split: [{ name: '김하늘', blocks: 1 }], dissolved: false },
          ],
        },
      ),
    );
    expect(v.mapping).toEqual([
      '‘화자 1’ → 김하늘 (발언 4개, 요약·할 일 표기도 함께)',
      '‘이준’ 그대로 (발언 3개)',
      '‘화자 2’ → 블록별: 박서준 3개 · 최나래 2개 (요약 표기는 그대로)',
      '‘(화자 미상)’ → 블록별: 김하늘 1개',
    ]);
    expect(v.notes).toContain('‘화자 2’은(는) 여러 사람으로 나뉘어 요약·할 일의 ‘화자 2’ 표기는 그대로 둡니다. 필요하면 요약에서 직접 고쳐 주세요.');
  });

  it('lists notes only for non-zero counts and words the offset by sign', () => {
    expect(clovaPreviewView(preview()).notes).toEqual([]);
    const v = clovaPreviewView(
      preview({ attendeesChange: true, attendeesBefore: ['이바다'] }, { counts: { clear: 1, mixed: 2, ambiguous: 3, none: 4, unnamed: 5 }, offsetSec: 7 }),
    );
    expect(v.notes).toEqual([
      '여러 사람이 섞인 블록 2개는 가장 오래 말한 사람으로 정했습니다.',
      '겹침이 비슷해 애매한 블록 3개는 아래 목록에서 확인해 주세요.',
      '클로바 노트와 시간이 겹치지 않는 블록 4개는 그대로 둡니다.',
      '클로바에서도 이름이 없는 화자의 블록 5개는 그대로 둡니다.',
      '클로바 노트 시각이 7초 이르게 적혀 있어 맞춰서 비교했습니다.',
      '참석자: 이바다 → 김하늘',
    ]);
    expect(clovaPreviewView(preview({}, { offsetSec: -3 })).notes).toEqual(['클로바 노트 시각이 3초 늦게 적혀 있어 맞춰서 비교했습니다.']);
    expect(clovaPreviewView(preview({ attendeesChange: true })).notes).toEqual(['참석자: 없음 → 김하늘']);
  });

  it('warns about the date, a reviewed meeting with renames, many mixed blocks and parser warnings', () => {
    expect(clovaPreviewView(preview()).warnings).toEqual([]);
    const v = clovaPreviewView(
      preview({ dateMismatch: { clova: '2026-11-29', meeting: '2026-11-30' }, reviewed: true }, { mixedRatio: 0.5, warnings: ['시간이 되돌아감'] }),
    );
    expect(v.warnings).toEqual([
      '클로바 노트 날짜(2026-11-29)가 이 회의 날짜(2026-11-30)와 다릅니다. 같은 회의인지 확인해 주세요.',
      '검토 완료된 회의입니다. 정리본의 화자 표기도 바뀝니다.',
      '이 회의의 화자 구분이 클로바와 많이 달라 여러 사람이 섞인 블록이 많습니다. 적용한 뒤 블록별로 확인해 주세요.',
      '시간이 되돌아감',
    ]);
    // a reviewed meeting without whole renames gets no reviewed warning
    expect(clovaPreviewView(preview({ reviewed: true }, { rename: {} })).warnings).toEqual([]);
  });

  it('caps the weak list at 20 lines plus a remainder line', () => {
    const weak = Array.from({ length: 23 }, (_, i) => ({
      index: i,
      startSec: 65 + i,
      from: i === 0 ? null : '화자 1',
      final: i === 1 ? null : '이준',
      kind: (['ambiguous', 'none', 'unnamed'] as const)[i % 3],
      via: (i === 2 ? 'time' : 'text') as 'time' | 'text',
      text: `내용 ${i}`,
    }));
    const v = clovaPreviewView(preview({ weak }));
    expect(v.weak).toHaveLength(21);
    expect(v.weak[0]).toBe('[1:05] (화자 미상) → 이준 · 애매함 · 내용 0');
    expect(v.weak[1]).toBe('[1:06] 화자 1 → (화자 미상) · 겹침 없음 · 내용 1');
    expect(v.weak[2]).toBe('[1:07] 화자 1 → 이준 · 클로바 이름 없음 · 시간 기준 · 내용 2');
    expect(v.weak[20]).toBe('외 3개');
  });
});

describe('clovaPreviewView text alignment', () => {
  it('words the by-text / by-time note in its three variants', () => {
    expect(clovaPreviewView(preview({}, { byText: 5, byTime: 2, eligible: 7 })).notes[0]).toBe(
      '문장이 맞는 블록 5개는 문장 위치로, 2개는 시간으로 화자를 정했습니다.',
    );
    expect(clovaPreviewView(preview({}, { byText: 5, byTime: 0, eligible: 5 })).notes[0]).toBe(
      '문장이 맞는 블록 5개의 화자를 문장 위치로 정했습니다.',
    );
    expect(clovaPreviewView(preview({}, { byText: 0, byTime: 4, eligible: 4 })).notes[0]).toBe(
      '문장으로 맞출 수 있는 블록이 없어 4개 모두 시간으로 화자를 정했습니다.',
    );
  });

  it('replaces the constant-offset sentence with the drift sentence from 3 s on', () => {
    const v = clovaPreviewView(preview({}, { byText: 3, byTime: 0, eligible: 3, offsetSec: -10, drift: { min: -50, max: -3 } }));
    expect(v.notes).toEqual([
      '문장이 맞는 블록 3개의 화자를 문장 위치로 정했습니다.',
      '이 회의의 블록 시각이 클로바 노트와 최대 50초 어긋나 있어 문장 위치로 맞췄습니다.',
    ]);
    const small = clovaPreviewView(preview({}, { byText: 3, byTime: 0, eligible: 3, offsetSec: 2, drift: { min: 1, max: 2 } }));
    expect(small.notes[1]).toBe('클로바 노트 시각이 2초 이르게 적혀 있어 맞춰서 비교했습니다.');
  });

  it('warns when most eligible blocks fell back to time', () => {
    const warn = '문장이 맞지 않아 시간으로 정한 블록이 많습니다. 이 회의는 블록 시각이 클로바 노트와 어긋날 수 있으니 적용한 뒤 블록별로 확인해 주세요.';
    expect(clovaPreviewView(preview({}, { byText: 1, byTime: 3, eligible: 4 })).warnings).toEqual([warn]);
    expect(clovaPreviewView(preview({}, { byText: 3, byTime: 1, eligible: 4 })).warnings).toEqual([]);
    expect(clovaPreviewView(preview({}, { byText: 0, byTime: 0, eligible: 4 })).warnings).toEqual([]);
  });
});

describe('clovaResultNotice', () => {
  const result = (over: Partial<ClovaSpeakerApplyResult>): ClovaSpeakerApplyResult => ({
    changed: 0,
    renamed: {},
    written: [],
    peopleCreated: [],
    peopleTrashed: [],
    warnings: [],
    undo: { label: 'x', files: [], trashed: [], tooLarge: false, createdAt: 0 },
    summaryStale: false,
    ...over,
  });

  it('words the result with and without whole renames and for an attendees-only change', () => {
    expect(clovaResultNotice(result({ changed: 5, renamed: { '화자 1': '김하늘' } }))).toBe(
      '클로바 노트의 화자를 가져왔습니다. 블록 5개를 바꿨습니다. 요약·프로젝트 노트의 화자 표기도 함께 바꿨습니다.',
    );
    expect(clovaResultNotice(result({ changed: 2 }))).toBe('클로바 노트의 화자를 가져왔습니다. 블록 2개를 바꿨습니다.');
    expect(clovaResultNotice(result({ changed: 0 }))).toBe('참석자 목록을 클로바 노트에 맞췄습니다.');
  });
});
