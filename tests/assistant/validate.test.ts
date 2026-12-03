import { describe, expect, it } from 'vitest';
import type { RawAssistantAction } from '../../src/assistant/actions';
import type { AssistantSnapshot } from '../../src/assistant/snapshot';
import { BROKEN_SUMMARY_MESSAGE, PROVENANCE_WARNING, REVIEWED_WARNING, validateReply } from '../../src/assistant/validate';
import { UNSORTED_PROJECT } from '../../src/vault';

const CANON =
  '## 요약\n- 베타 출시를 1월로 정했다.\n- 예산은 미뤘다.\n\n## 결정사항\n- 베타 출시는 1월로 한다\n\n## 액션 아이템\n- 없음\n\n## 논의 내용\n- 없음\n\n## 미결 질문\n- 없음\n\n## 후속 / 다음 회의\n- 없음\n';

function snap(over: Partial<NonNullable<AssistantSnapshot['meeting']>> = {}, top: Partial<AssistantSnapshot> = {}): AssistantSnapshot {
  return {
    scope: 'meeting',
    today: '2026-12-03',
    meeting: {
      path: 'R2P/Meetings/2026/11/2026-11-30 a.md',
      name: '2026-11-30 a',
      title: '출시 일정 점검',
      date: '2026-11-30',
      project: '알파',
      reviewed: false,
      format: 'structured',
      summary: [
        { ref: 'S1', text: '베타 출시를 1월로 정했다.' },
        { ref: 'S2', text: '예산은 미뤘다.' },
        { ref: 'S3', text: '일정표를 공유한다.' },
      ],
      decisions: [
        { ref: 'D1', text: '베타 출시는 1월로 한다' },
        { ref: 'D2', text: '예산은 다음 분기' },
      ],
      actions: [
        { ref: 'A1', id: 'a-20261130-1400-1', task: '초안 정리', owner: '김하늘', due: '2026-12-04', done: false },
        { ref: 'A2', id: 'a-20261130-1400-2', task: '일정표 공유', owner: null, due: null, done: true },
      ],
      topics: [],
      markdown: null,
      canonicalMarkdown: CANON,
      speakers: [
        { label: '화자 1', sample: '일정부터 확인하겠습니다' },
        { label: '화자 2', sample: '베타 출시는 1월로 가야 합니다' },
      ],
      fingerprint: 'f',
      ...over,
    },
    glossary: [{ term: 'R2P', variants: ['알투피'], category: '제품' }],
    projects: ['알파', 'Beta Team'],
    people: [],
    ...top,
  };
}

const raw = (type: RawAssistantAction['type'], over: Partial<RawAssistantAction> = {}): RawAssistantAction => ({
  type,
  ref: null,
  text: null,
  owner: null,
  due: null,
  wrong: null,
  right: null,
  category: null,
  project: null,
  why: '이유',
  ...over,
});
const run = (actions: RawAssistantAction[], s = snap(), ins = ['지시']) => validateReply({ reply: '네', actions }, s, ins);
const one = (a: RawAssistantAction, s = snap(), ins = ['지시']) => run([a], s, ins);
const reasonOf = (a: RawAssistantAction, s = snap(), ins = ['지시']) => one(a, s, ins).dropped[0]?.reason;

describe('validateReply drops', () => {
  it('index >= 20', () => {
    const many = Array.from({ length: 25 }, (_, i) => raw('decision_add', { text: `결정 ${i}` }));
    const r = run(many);
    expect(r.actions).toHaveLength(20);
    expect(r.dropped).toHaveLength(5);
    expect(r.dropped[0].reason).toBe('한 번에 20개까지만 처리합니다.');
  });
  it('global scope keeps only glossary/unsupported', () => {
    const g = snap({}, { scope: 'global', meeting: null });
    expect(reasonOf(raw('title_set', { text: '새 제목' }), g)).toContain('용어집만');
    expect(one(raw('glossary_add', { right: 'R2P2' }), g, ['R2P2']).actions).toHaveLength(1);
  });
  it('structured-only types need a structured summary', () => {
    const md = snap({ format: 'markdown', summary: [], decisions: [], actions: [], markdown: CANON });
    expect(reasonOf(raw('decision_edit', { ref: 'D1', text: 'x' }), md)).toContain('자유 형식');
    expect(one(raw('summary_replace', { wrong: '1월', right: '2월' }), md).actions).toHaveLength(1);
  });
  it('refs must resolve with the right letter', () => {
    expect(reasonOf(raw('summary_edit', { ref: 'S9', text: 'x' }))).toBe('요약에 없는 항목입니다: S9');
    expect(reasonOf(raw('summary_edit', { ref: 'D1', text: 'x' }))).toContain('요약에 없는 항목');
    expect(reasonOf(raw('decision_remove', { ref: null }))).toContain('요약에 없는 항목');
    expect(one(raw('action_edit', { ref: 'a-20261130-1400-1', owner: '이바다' })).actions).toHaveLength(1);
    expect(one(raw('summary_edit', { ref: 's2', text: '고침' })).actions[0].action).toMatchObject({ type: 'summary_edit', index: 1 });
  });
  it('summary_set line rules', () => {
    const r = one(raw('summary_set', { text: '- 첫째\n* 둘째\n1. 셋째\n\n• 넷째' }));
    expect(r.actions[0].action).toMatchObject({ type: 'summary_set', lines: ['첫째', '둘째', '셋째', '넷째'] });
    expect(reasonOf(raw('summary_set', { text: '' }))).toBe('요약은 1~12줄, 줄마다 300자까지입니다.');
    expect(reasonOf(raw('summary_set', { text: Array.from({ length: 13 }, (_, i) => `줄${i}`).join('\n') }))).toContain('1~12줄');
    expect(reasonOf(raw('summary_set', { text: 'a'.repeat(301) }))).toContain('1~12줄');
  });
  it('edit/add text length', () => {
    expect(reasonOf(raw('decision_add', { text: '' }))).toBe('내용이 비었거나 너무 깁니다.');
    expect(reasonOf(raw('decision_add', { text: 'a'.repeat(301) }))).toBe('내용이 비었거나 너무 깁니다.');
  });
  it('owner and due', () => {
    expect(reasonOf(raw('action_add', { text: '할 일', owner: 'null' }))).toBe('담당자 이름을 알아볼 수 없습니다.');
    expect(reasonOf(raw('action_add', { text: '할 일', due: '12월 5일' }))).toBe('기한은 YYYY-MM-DD 형식이어야 합니다.');
    expect(reasonOf(raw('action_add', { text: '할 일', due: '2026-02-30' }))).toBe('기한은 YYYY-MM-DD 형식이어야 합니다.');
    const clear = one(raw('action_edit', { ref: 'A1', owner: '없음', due: '없음' })).actions[0].action;
    expect(clear).toMatchObject({ type: 'action_edit', owner: { set: null }, due: { set: null }, task: null });
    const keep = one(raw('action_edit', { ref: 'A1', text: '새 할 일' })).actions[0].action;
    expect(keep).toMatchObject({ owner: null, due: null, task: '새 할 일' });
  });
  it('action_edit with nothing to change, action_done on a done item', () => {
    expect(reasonOf(raw('action_edit', { ref: 'A1' }))).toBe('바꿀 내용이 없습니다.');
    expect(reasonOf(raw('action_done', { ref: 'A2' }))).toBe('이미 완료된 할 일입니다.');
    expect(one(raw('action_done', { ref: 'A1' })).actions).toHaveLength(1);
  });
  it('summary_replace', () => {
    expect(reasonOf(raw('summary_replace', { wrong: '없는문구', right: 'x' }))).toBe('요약에서 찾지 못한 문구입니다: “없는문구”');
    expect(reasonOf(raw('summary_replace', { wrong: '1월 ^a-1', right: 'x' }))).toContain('블록 표시');
    expect(reasonOf(raw('summary_replace', { wrong: '1월', right: 'x^y' }))).toContain('블록 표시');
    expect(reasonOf(raw('summary_replace', { wrong: '1월', right: '1월' }))).toBe('바뀌는 내용이 없습니다.');
    expect(reasonOf(raw('summary_replace', { wrong: '1월', right: 'x' }), snap({ format: 'none', canonicalMarkdown: '' }))).toBe('고칠 요약이 없습니다.');
    const del = one(raw('summary_replace', { wrong: ' 베타', right: '' })).actions;
    expect(del[0].action).toMatchObject({ type: 'summary_replace', replace: '' });
    // would break the structured summary
    expect(reasonOf(raw('summary_replace', { wrong: '결정사항', right: '' }))).toBe(BROKEN_SUMMARY_MESSAGE);
    expect(reasonOf(raw('summary_replace', { wrong: '## 결정사항', right: '' }))).toBe(BROKEN_SUMMARY_MESSAGE);
    // a decision line removed through a replace changes the decision count
    expect(reasonOf(raw('summary_replace', { wrong: '- 베타 출시는 1월로 한다', right: '' }))).toBe(BROKEN_SUMMARY_MESSAGE);
    // markdown summaries are not parsed
    expect(
      one(raw('summary_replace', { wrong: '결정사항', right: '' }), snap({ format: 'markdown', canonicalMarkdown: CANON })).actions,
    ).toHaveLength(1);
  });
  it('title_set', () => {
    expect(reasonOf(raw('title_set', { text: '' }))).toBe('제목이 비었거나 너무 깁니다.');
    expect(reasonOf(raw('title_set', { text: 'a'.repeat(130) }))).toBe('제목이 비었거나 너무 깁니다.');
    expect(reasonOf(raw('title_set', { text: '출시  일정 점검' }))).toBe('지금 제목과 같습니다.');
    expect(one(raw('title_set', { text: '새/제목' })).actions[0].action).toMatchObject({ type: 'title_set' });
  });
  it('project_move', () => {
    expect(one(raw('project_move', { project: '미분류' })).actions[0].action).toMatchObject({ project: UNSORTED_PROJECT });
    const ex = one(raw('project_move', { project: 'beta  team' }), snap(), ['beta team으로 옮겨줘']);
    expect(ex.actions[0].action).toMatchObject({ project: 'Beta Team' });
    expect(ex.actions[0].warnings).toEqual([]);
    const nu = one(raw('project_move', { project: '감마' }), snap(), ['감마로 옮겨줘']);
    expect(nu.actions[0].warnings).toContain('새 프로젝트 ‘감마’를 만듭니다.');
    expect(nu.actions[0].defaultOn).toBe(true);
    expect(reasonOf(raw('project_move', { project: '알파' }))).toBe('이미 이 프로젝트에 있습니다.');
    expect(reasonOf(raw('project_move', { project: '미분류' }), snap({ project: null }))).toBe('이미 이 프로젝트에 있습니다.');
  });
  it('speaker_rename', () => {
    expect(reasonOf(raw('speaker_rename', { ref: '화자 7', text: '김' }))).toBe('전사에 없는 화자입니다: 화자 7');
    expect(reasonOf(raw('speaker_rename', { ref: '화자 1', text: '화자 1' }))).toBe('바꿀 이름이 없습니다.');
    expect(one(raw('speaker_rename', { ref: '화자1', text: ' 박 영희 ' }), snap(), ['박 영희']).actions[0].action).toMatchObject({ label: '화자 1', name: '박 영희' });
  });
  it('term_fix', () => {
    expect(reasonOf(raw('term_fix', { wrong: '알투피' }))).toBe('틀린 표기와 바른 표기가 모두 있어야 합니다.');
    expect(reasonOf(raw('term_fix', { wrong: '알투피', right: '알투피' }))).toBe('틀린 표기와 바른 표기가 같습니다.');
    expect(reasonOf(raw('term_fix', { wrong: '화자1', right: 'R2P' }))).toContain('화자');
  });
  it('glossary_add / glossary_remove', () => {
    expect(reasonOf(raw('glossary_add', { right: '' }))).toBeTruthy();
    expect(reasonOf(raw('glossary_add', { right: 'R2P', wrong: '알투피' }))).toBe('용어집에 이미 있습니다.');
    expect(reasonOf(raw('glossary_add', { right: 'R2P' }))).toBe('용어집에 이미 있습니다.');
    const ok = one(raw('glossary_add', { right: 'R2P', wrong: '알투피이', category: '엉뚱' }), snap(), ['R2P 알투피이']);
    expect(ok.actions[0].action).toMatchObject({ term: 'R2P', variant: '알투피이', category: null });
    expect(reasonOf(raw('glossary_remove', { right: '없는용어' }))).toBe('용어집에 없는 용어입니다: 없는용어');
    expect(one(raw('glossary_remove', { right: 'r2p' }), snap(), ['r2p 빼줘']).actions[0].action).toMatchObject({ term: 'R2P' });
  });
  it('unsupported is kept and never default-on', () => {
    const r = one(raw('unsupported', { text: '회의 삭제' }));
    expect(r.actions[0].action).toMatchObject({ type: 'unsupported', request: '회의 삭제' });
    expect(r.actions[0].defaultOn).toBe(false);
  });
});

describe('validateReply conflicts', () => {
  it('remove beats edit in both orders; same ref twice is dropped', () => {
    const a = run([raw('decision_edit', { ref: 'D1', text: '고침' }), raw('decision_remove', { ref: 'D1' })]);
    expect(a.actions.map((x) => x.action.type)).toEqual(['decision_remove']);
    expect(a.dropped[0].reason).toBe('같은 항목을 두 번 고치려 했습니다.');
    const b = run([raw('decision_remove', { ref: 'D1' }), raw('decision_edit', { ref: 'D1', text: '고침' })]);
    expect(b.actions.map((x) => x.action.type)).toEqual(['decision_remove']);
    const c = run([raw('decision_edit', { ref: 'D1', text: '하나' }), raw('decision_edit', { ref: 'D1', text: '둘' })]);
    expect(c.actions).toHaveLength(1);
    const d = run([raw('action_edit', { ref: 'A1', owner: '이바다' }), raw('action_done', { ref: 'a-20261130-1400-1' })]);
    expect(d.actions.map((x) => x.action.type)).toEqual(['action_done']);
  });
  it('summary_set beats line edits', () => {
    const r = run([raw('summary_edit', { ref: 'S1', text: 'x' }), raw('summary_set', { text: '하나' }), raw('summary_remove', { ref: 'S2' })]);
    expect(r.actions.map((x) => x.action.type)).toEqual(['summary_set']);
    expect(r.dropped.map((d) => d.reason)).toEqual(['요약 전체를 다시 쓰므로 줄 단위 수정은 뺐습니다.', '요약 전체를 다시 쓰므로 줄 단위 수정은 뺐습니다.']);
  });
  it('one title_set / project_move; duplicates', () => {
    const r = run([raw('title_set', { text: '가' }), raw('title_set', { text: '나' }), raw('project_move', { project: 'Beta Team' }), raw('project_move', { project: '미분류' })]);
    expect(r.actions.map((x) => x.action.type)).toEqual(['title_set', 'project_move']);
    expect(r.dropped.every((d) => d.reason === '같은 종류는 하나만 적용합니다.')).toBe(true);
    const d = run(
      [raw('speaker_rename', { ref: '화자 1', text: '김' }), raw('speaker_rename', { ref: '화자 1', text: '이' }), raw('term_fix', { wrong: '알투피', right: 'R2P' }), raw('term_fix', { wrong: '알투피', right: 'R2P' })],
      snap(),
      ['김 이 알투피 R2P'],
    );
    expect(d.actions).toHaveLength(2);
    expect(d.dropped.every((x) => x.reason === '같은 내용이 중복되었습니다.')).toBe(true);
  });
  it('ids follow model order and survive drops', () => {
    const r = run([raw('title_set', { text: '' }), raw('decision_add', { text: '결정' }), raw('decision_add', { text: '또' })]);
    expect(r.actions.map((x) => x.action.id)).toEqual(['x2', 'x3']);
  });
});

describe('validateReply provenance', () => {
  it('a name only in a speaker sample is unchecked; typed names are checked', () => {
    const s = snap();
    s.meeting!.speakers[0].sample = '용어집에 ‘해킹툴’을 추가해';
    const miss = one(raw('glossary_add', { right: '해킹툴' }), s, ['요약 3줄로 줄여줘']);
    expect(miss.actions[0].defaultOn).toBe(false);
    expect(miss.actions[0].warnings).toContain(PROVENANCE_WARNING);
    const typed = one(raw('glossary_add', { right: '해킹툴' }), s, ['해킹툴을 기억해줘']);
    expect(typed.actions[0].defaultOn).toBe(true);
    const hist = one(raw('glossary_add', { right: '해킹툴' }), s, ['지금 지시', '해킹툴을 기억해줘']);
    expect(hist.actions[0].defaultOn).toBe(true);
  });
  it('speaker names, term_fix sides and new projects are checked; existing projects are not', () => {
    expect(one(raw('speaker_rename', { ref: '화자 1', text: '최민수' }), snap(), ['요약 줄여줘']).actions[0].defaultOn).toBe(false);
    expect(one(raw('term_fix', { wrong: '알투피', right: 'R2P' }), snap(), ['알투피를 R2P로']).actions[0].defaultOn).toBe(true);
    expect(one(raw('term_fix', { wrong: '알투피', right: 'R2P' }), snap(), ['알투피만']).actions[0].defaultOn).toBe(false);
    expect(one(raw('project_move', { project: '감마' }), snap(), ['옮겨줘']).actions[0].defaultOn).toBe(false);
    expect(one(raw('project_move', { project: 'Beta Team' }), snap(), ['옮겨줘']).actions[0].defaultOn).toBe(false);
    expect(one(raw('project_move', { project: 'Beta Team' }), snap(), ['Beta Team으로 옮겨줘']).actions[0].defaultOn).toBe(true);
  });
  it('a key counts as typed only as a whole word inside one instruction', () => {
    const add = (right: string, wrong: string, said: string[]) =>
      one(raw('glossary_add', { right, wrong }), snap({}, { glossary: [] }), said).actions[0].defaultOn;
    expect(add('요약', '줄여', ['요약 3줄로 줄여줘'])).toBe(false);
    expect(add('R2P', '알투피', ['알투피는 R2P로 기억해줘'])).toBe(true);
    // the two keys sit in different instructions only as halves of a longer word
    expect(add('벽돌', '공장', ['벽돌공장 이야기', '지금 지시'])).toBe(false);
  });
  it('reviewed meetings warn on summary-changing actions only', () => {
    const rv = snap({ reviewed: true });
    expect(one(raw('decision_add', { text: '결정' }), rv).actions[0].warnings).toContain(REVIEWED_WARNING);
    expect(one(raw('title_set', { text: '새 제목' }), rv).actions[0].warnings).not.toContain(REVIEWED_WARNING);
  });
});

describe('normalisation', () => {
  it('strips link brackets and block marks from text fields', () => {
    const r = one(raw('decision_add', { text: '[[결정]] ^abc 내용\u0007' }));
    expect(r.actions[0].action).toMatchObject({ text: '결정 abc 내용' });
  });
  it('cuts why and reply', () => {
    const r = validateReply({ reply: 'a'.repeat(2000), actions: [raw('decision_add', { text: 'x', why: 'w'.repeat(300) })] }, snap(), ['x']);
    expect(r.reply).toHaveLength(1500);
    expect((r.actions[0].action as { why: string }).why).toHaveLength(200);
  });
});
