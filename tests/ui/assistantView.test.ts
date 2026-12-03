import { describe, expect, it } from 'vitest';
import type { AssistantApplyResult } from '../../src/assistant/apply';
import { buildSnapshot } from '../../src/assistant/snapshot';
import { describeAssistantAction, doneSummary, outcomeLine } from '../../src/ui/logic/assistantView';
import { proposeWith, raw, seed } from '../assistant/helpers';

const INSTR = '알투피는 R2P로 기억하고 화자 2는 박영희 제목은 새 제목 프로젝트는 감마 담당은 이바다';

describe('describeAssistantAction', () => {
  it('labels every kind', async () => {
    const s = await seed();
    const p = await proposeWith(s.deps, s.meetingPath, INSTR, [
      raw('summary_edit', { ref: 'S2', text: '새 줄' }),
      raw('summary_remove', { ref: 'S3' }),
      raw('decision_add', { text: '새 결정' }),
      raw('decision_edit', { ref: 'D1', text: '고친 결정' }),
      raw('decision_remove', { ref: 'D2' }),
      raw('action_add', { text: '보고서', owner: '이바다', due: '2026-12-10' }),
      raw('action_remove', { ref: 'A2' }),
      raw('action_done', { ref: 'A1' }),
      raw('summary_replace', { wrong: '이번 주', right: '' }),
      raw('title_set', { text: '새 제목' }),
      raw('project_move', { project: '감마' }),
      raw('speaker_rename', { ref: '화자 2', text: '박영희' }),
      raw('term_fix', { wrong: '알투피', right: 'R2P' }),
      raw('glossary_add', { right: 'R2P', wrong: '알투피', category: '제품' }),
      raw('unsupported', { text: '회의 삭제' }),
    ]);
    const views = p.result.actions.map((a) => describeAssistantAction(a.action, p.snapshot));
    const byKind = (k: string) => views.find((v) => v.kindLabel === k);
    expect(byKind('요약 고치기')).toMatchObject({ title: '예산은 미뤘다.', before: '예산은 미뤘다.', after: '새 줄' });
    expect(byKind('요약 줄 빼기')?.note).toBe('이 줄을 뺍니다.');
    expect(byKind('결정 빼기')).toMatchObject({ title: '예산은 다음 분기에 정한다', after: null });
    expect(byKind('결정 추가')?.target).toBe('회의 노트 › 결정사항 · 프로젝트 노트');
    expect(byKind('할 일 완료')?.note).toBe('완료로 표시합니다.');
    expect(byKind('문구 바꾸기')?.pairs[0].after).toBe('(삭제)');
    expect(byKind('제목 바꾸기')).toMatchObject({ before: '출시 일정 점검', after: '새 제목' });
    expect(byKind('프로젝트 옮기기')).toMatchObject({ before: '알파', after: '감마' });
    expect(byKind('화자 이름')?.title).toBe('화자 2 → 박영희');
    expect(byKind('용어 고치기')?.title).toBe('알투피 → R2P');
    expect(byKind('용어집에 기억')?.after).toBe('R2P (틀린 표기: 알투피) [제품]');
    expect(byKind('직접 하셔야 하는 일')?.disabledReason).toBe('여기서 할 수 없는 일입니다.');
    expect(views).toHaveLength(p.result.actions.length);
  });

  it('describes a whole-summary rewrite', async () => {
    const s = await seed();
    const p = await proposeWith(s.deps, s.meetingPath, '요약 두 줄로 줄여줘', [raw('summary_set', { text: '하나\n둘' })]);
    const v = describeAssistantAction(p.result.actions[0].action, p.snapshot);
    expect(v).toMatchObject({ kindLabel: '요약 다시 쓰기', title: '요약 2줄', after: '하나\n둘' });
  });

  it('shows the glossary entry that glossary_remove would remove', async () => {
    const s = await seed();
    const snap = await buildSnapshot(s.deps, null);
    const v = describeAssistantAction({ id: 'x1', type: 'glossary_remove', term: '없는 용어', why: '' }, snap);
    expect(v).toMatchObject({ kindLabel: '용어집에서 빼기', before: '없는 용어' });
  });
});

describe('outcomeLine and doneSummary', () => {
  const v = { id: 'x1', kindLabel: '제목 바꾸기', title: '새 제목', target: '', before: null, after: null, pairs: [], note: null, disabledReason: null };
  it('formats the three statuses', () => {
    expect(outcomeLine({ id: 'x1', status: 'applied', message: null }, v)).toBe('✓ 제목 바꾸기 · 새 제목');
    expect(outcomeLine({ id: 'x1', status: 'skipped', message: '없음' }, v)).toBe('– 제목 바꾸기 · 새 제목: 없음');
    expect(outcomeLine({ id: 'x1', status: 'failed', message: '실패' }, v)).toBe('✗ 제목 바꾸기 · 새 제목: 실패');
  });
  it('summarises', () => {
    const r = (st: ('applied' | 'skipped' | 'failed')[]): AssistantApplyResult => ({
      outcomes: st.map((status, i) => ({ id: `x${i}`, status, message: null })),
      written: [],
      warnings: [],
      undo: null,
      meetingPath: null,
      glossaryChanged: [],
    });
    expect(doneSummary(r(['applied', 'applied']))).toBe('2개를 적용했습니다.');
    expect(doneSummary(r(['applied', 'skipped', 'failed']))).toBe('1개를 적용했습니다. 1개는 건너뛰었습니다. 1개는 실패했습니다.');
    expect(doneSummary(r(['skipped']))).toBe('적용된 것이 없습니다.');
  });
});
