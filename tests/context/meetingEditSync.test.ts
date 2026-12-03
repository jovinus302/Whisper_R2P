import { describe, expect, it } from 'vitest';
import { emptyDelta } from '../../src/app/summaryEdits';
import { syncSummaryEditToProject, syncSummaryEditToProjectText } from '../../src/context';
import { notesConfig } from '../../src/app';
import { newAction } from '../../src/vault';
import { seed } from '../assistant/helpers';

const PROJECT = 'R2P/Projects/알파/알파.md';
const NAME = '2026-11-30 1400 출시 일정 점검';
const ID1 = 'a-20261130-1400-1';
const ID2 = 'a-20261130-1400-2';

async function setup() {
  const s = await seed();
  return { ...s, note: (await s.vault.read(PROJECT)) as string };
}
const run = (note: string, d = emptyDelta()) => syncSummaryEditToProjectText(note, PROJECT, NAME, '2026-11-30', d, '2026-12-03');
const OTHER_DECISION = '- 2026-11-20 베타 출시는 1월로 한다 ([[다른 회의]])';
const OTHER_ACTION = '- [ ] 초안 정리 — 화자 1 (출처 [[다른 회의]]) ^a-20261120-0900-1';

describe('syncSummaryEditToProjectText', () => {
  it('removes, edits and adds decisions of this meeting only', async () => {
    const { note } = await setup();
    const withOther = note.replace('<!-- r2p:end decisions -->', `${OTHER_DECISION}\n<!-- r2p:end decisions -->`);
    const d = emptyDelta();
    d.decisionsRemoved.push('베타 출시는 1월로 한다');
    d.decisionsEdited.push({ before: '예산은 다음 분기에 정한다', after: '예산은 내년에 정한다' });
    d.decisionsAdded.push('새 결정');
    const r = run(withOther, d);
    expect(r.changed).toBe(true);
    expect(r.text).toContain(OTHER_DECISION);
    expect(r.text).not.toContain(`- 2026-11-30 베타 출시는 1월로 한다 ([[${NAME}]])`);
    expect(r.text).toContain(`- 2026-11-30 예산은 내년에 정한다 ([[${NAME}]])`);
    expect(r.text).toContain(`- 2026-11-30 새 결정 ([[${NAME}]])`);
  });

  it('edits, adds and removes actions; keeps others and the rest of the note', async () => {
    const { note } = await setup();
    const withOther = note.replace('<!-- r2p:end actions -->', `${OTHER_ACTION}\n<!-- r2p:end actions -->`);
    const d = emptyDelta();
    const before = newAction({ id: ID1, task: '초안 정리', owner: '화자 1', ownerInferred: false, due: '2026-12-04' });
    d.actionsEdited.push({ before, after: { ...before, owner: '김철수', due: null } });
    d.actionsRemoved.push(newAction({ id: ID2, task: '일정표 공유' }));
    d.actionsAdded.push(newAction({ id: 'a-20261130-1400-3', task: '새 일', owner: '이바다' }));
    const r = run(withOther, d);
    expect(r.text).toContain(OTHER_ACTION);
    expect(r.text).toMatch(new RegExp(`- \\[ \\] 초안 정리 — \\[\\[김철수\\]\\] \\(출처 \\[\\[${NAME}\\]\\]\\) \\^${ID1}`));
    expect(r.text.split('\n').find((l) => l.includes(`^${ID1}`))).not.toContain('📅');
    expect(r.text).toContain('    - 2026-12-03 변경 전: 초안 정리 — 화자 1 📅 2026-12-04');
    expect(r.text).not.toContain(`^${ID2}`);
    expect(r.text).toContain('새 일');
    expect(r.text).toContain('^a-20261130-1400-3');
    // outside the managed blocks nothing changes
    const strip = (t: string): string => t.replace(/<!-- r2p:begin (actions|decisions) -->[\s\S]*?<!-- r2p:end \1 -->/g, '');
    expect(strip(r.text)).toBe(strip(withOther));
  });

  it('keeps an item that has history, with a warning; an unknown id is a no-op', async () => {
    const { note } = await setup();
    const withHistory = note.replace(`^${ID1}`, `^${ID1}\n    - 2026-12-01 변경 전: 초안 (메모)`);
    const d = emptyDelta();
    d.actionsRemoved.push(newAction({ id: ID1, task: '초안 정리' }));
    d.actionsRemoved.push(newAction({ id: 'a-unknown-1', task: '없는 일' }));
    const r = run(withHistory, d);
    expect(r.text).toContain(`^${ID1}`);
    expect(r.warnings).toEqual(['프로젝트 노트의 할 일 ‘초안 정리’은 이미 처리·변경된 기록이 있어 그대로 두었습니다.']);
    expect(run(note, { ...emptyDelta(), actionsRemoved: [newAction({ id: 'a-unknown-1', task: 'x' })] }).changed).toBe(false);
  });
});

describe('syncSummaryEditToProject', () => {
  it('writes the project note and the pack for a filed meeting', async () => {
    const s = await setup();
    const d = emptyDelta();
    d.decisionsRemoved.push('예산은 다음 분기에 정한다');
    const r = await syncSummaryEditToProject(s.vault, notesConfig(s.deps.settings), s.meetingPath, d, new Date(2026, 11, 3, 9, 0, 0));
    expect(r.written).toContain(PROJECT);
    expect(s.vault.get(PROJECT)).not.toContain('예산은 다음 분기에 정한다');
  });

  it('writes nothing for an unsorted meeting', async () => {
    const s = await seed({ project: 'Unsorted' });
    const d = emptyDelta();
    d.decisionsRemoved.push('x');
    const before = s.vault.writes.length;
    const r = await syncSummaryEditToProject(s.vault, notesConfig(s.deps.settings), s.meetingPath, d, new Date(2026, 11, 3, 9, 0, 0));
    expect(r.written).toEqual([]);
    expect(s.vault.writes.length).toBe(before);
  });
});
