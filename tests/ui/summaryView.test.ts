import { describe, expect, it } from 'vitest';
import type { MeetingActionView } from '../../src/app/meetingReadModel';
import { actionDoneNotice, actionMeta, isOverdue, summaryBlocks } from '../../src/ui/logic/summaryView';
import { newAction } from '../../src/vault';
import { makeSummary } from '../vault/fixtures';

const view = (over = {}, done = false): MeetingActionView => ({
  item: newAction({ id: 'a-1', task: '견적서 발송', owner: '홍길동', due: '2026-12-05', ...over }),
  done,
  inProject: true,
  doneDate: null,
  resolvedIn: null,
});

describe('summaryBlocks', () => {
  it('orders the blocks and hides empty optional ones', () => {
    const blocks = summaryBlocks(makeSummary(), [view()]);
    expect(blocks.map((b) => b.id)).toEqual(['summary', 'decisions', 'actions', 'openQuestions', 'topics']);
    const dec = blocks[1];
    if (dec.kind === 'lines') expect(dec.items[0]).toMatchObject({ text: '베타 출시는 1월로 확정', speaker: '이바다', timestamps: [40] });
  });

  it('empty decisions, actions and questions say 없음; empty summary is hidden', () => {
    const blocks = summaryBlocks(makeSummary({ summary: [], decisions: [], openQuestions: [], topics: [], actionItems: [] }), []);
    expect(blocks.map((b) => b.id)).toEqual(['decisions', 'actions', 'openQuestions']);
    for (const b of blocks) expect(b.kind === 'topics' ? '' : b.emptyText).toBe('없음');
  });

  it('formats clarifications and corrections', () => {
    const s = makeSummary({
      clarifications: [{ speaker: '김하늘', notThis: '출시', butThis: '공개 테스트', timestamps: [10] }],
      corrections: [{ heard: '알파', corrected: '알파(프로젝트명)', basis: '문맥' }],
      followUps: ['다음 주 점검'],
    });
    const blocks = summaryBlocks(s, []);
    expect(blocks.map((b) => b.id)).toEqual(['summary', 'decisions', 'actions', 'openQuestions', 'followUps', 'clarifications', 'topics', 'corrections']);
    const cl = blocks.find((b) => b.id === 'clarifications');
    if (cl?.kind === 'lines') expect(cl.items[0].text).toBe('"출시"가 아니라 "공개 테스트"');
    const co = blocks.find((b) => b.id === 'corrections');
    if (co?.kind === 'lines') expect(co.items[0].text).toBe('"알파" → "알파(프로젝트명)" (문맥)');
  });
});

describe('actions', () => {
  it('overdue only for open items past due', () => {
    expect(isOverdue('2026-12-05', false, '2026-12-06')).toBe(true);
    expect(isOverdue('2026-12-05', true, '2026-12-06')).toBe(false);
    expect(isOverdue('2026-12-05', false, '2026-12-05')).toBe(false);
    expect(isOverdue(null, false, '2026-12-06')).toBe(false);
  });

  it('actionMeta marks inferred owners', () => {
    expect(actionMeta(view({ ownerInferred: true }), '2026-12-01')).toEqual({ owner: '홍길동 (추정)', due: '2026-12-05', overdue: false });
    expect(actionMeta(view({ owner: null, due: null }), '2026-12-01')).toEqual({ owner: null, due: null, overdue: false });
  });

  it('actionDoneNotice names the updated notes', () => {
    expect(actionDoneNotice('견적서 발송', { meetingUpdated: true, projectUpdated: true, written: ['R2P/Projects/알파/알파 - context pack.md'] })).toBe(
      '완료로 표시했습니다: 견적서 발송 (회의 노트, 프로젝트 노트, 맥락 팩 갱신)',
    );
    expect(actionDoneNotice('x', { meetingUpdated: true, projectUpdated: false, written: [] })).toBe('완료로 표시했습니다: x (회의 노트 갱신)');
  });
});
