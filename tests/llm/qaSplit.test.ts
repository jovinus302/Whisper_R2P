import { describe, expect, it } from 'vitest';
import { QA_SPLIT_SCHEMA, buildQaSplitUser, confirmQaSplits, type QaModelItem } from '../../src/llm';
import { FakeLlm, jsonResult } from './fakeLlm';

const item = (over: Partial<QaModelItem> = {}): QaModelItem => ({
  id: 'b3',
  speakers: ['S0', 'S1'],
  before: [{ who: 'S1', text: '앞 발언입니다.' }],
  after: [{ who: 'S1', text: '뒤 발언입니다.' }],
  pieces: ['하늘님, 다 됐어요?', '네, 됐습니다.'],
  check: [1],
  ...over,
});

describe('buildQaSplitUser', () => {
  it('uses stand-in tokens, numbered pieces and the check list', () => {
    const u = buildQaSplitUser([item()]);
    expect(u).toContain('<block id="b3">');
    expect(u).toContain('S0 (this block), S1');
    expect(u).toContain('[0] 하늘님, 다 됐어요?');
    expect(u).toContain('[1] 네, 됐습니다.');
    expect(u).toContain('<check>1</check>');
  });

  it('long blocks send only pieces near the heuristic cuts with their true indices', () => {
    const pieces = Array.from({ length: 60 }, (_, i) => `문장${i}.`);
    const u = buildQaSplitUser([item({ pieces, check: [30] })]);
    expect(u).toContain('[30] 문장30.');
    expect(u).toContain('[26] 문장26.');
    expect(u).not.toContain('[10] 문장10.');
    expect(u).toContain('…');
  });

  it('cuts long context lines', () => {
    const u = buildQaSplitUser([item({ before: [{ who: 'S1', text: '가'.repeat(300) }] })]);
    expect(u.split('\n').find((l) => l.startsWith('S1: '))!.length).toBeLessThan(180);
  });
});

describe('confirmQaSplits', () => {
  const ok = { blocks: [{ id: 'b3', reason: '답', splits: [{ at: 1, who: 'S1', confidence: 'high' }] }] };

  it('returns the blocks by id', async () => {
    const llm = new FakeLlm([jsonResult(ok)]);
    const r = await confirmQaSplits(llm, { model: 'light', items: [item()] });
    expect(r?.get('b3')?.splits[0].at).toBe(1);
    expect(llm.calls[0].model).toBe('light');
  });

  it('is null on a gateway error and never throws', async () => {
    expect(await confirmQaSplits(new FakeLlm([new Error('x'), new Error('x')]), { model: 'm', items: [item()] })).toBeNull();
  });

  it('repairs a schema-invalid reply once, then gives up with null', async () => {
    const bad = jsonResult({ blocks: [{ id: 'b3' }] });
    const fixed = new FakeLlm([bad, jsonResult(ok)]);
    expect((await confirmQaSplits(fixed, { model: 'm', items: [item()] }))?.has('b3')).toBe(true);
    expect(fixed.calls).toHaveLength(2);
    expect(await confirmQaSplits(new FakeLlm([bad, bad]), { model: 'm', items: [item()] })).toBeNull();
  });

  it('schema requires id, splits and reason', () => {
    expect(JSON.stringify(QA_SPLIT_SCHEMA)).toContain('"required":["id","splits","reason"]');
  });
});
