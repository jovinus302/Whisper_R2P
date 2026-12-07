import { describe, expect, it } from 'vitest';
import { ROW_QUIET_MS, RedoMachine } from '../../src/ui/logic/summaryRedo';

const P = 'R2P/Meetings/2026/11/a.md';

describe('RedoMachine', () => {
  it('batch changes are due at once, row changes after the quiet time', () => {
    const m = new RedoMachine();
    expect(m.onSpeakerChange(P, 'batch', 1000)).toEqual({ kind: 'scheduled', dueAt: 1000, trigger: 'batch' });
    const q = 'other.md';
    expect(m.onSpeakerChange(q, 'row', 1000)).toEqual({ kind: 'scheduled', dueAt: 1000 + ROW_QUIET_MS, trigger: 'row' });
    expect(ROW_QUIET_MS).toBe(20_000);
    expect(m.due(1000)).toEqual([P]);
    expect(m.due(1000 + ROW_QUIET_MS)).toEqual([P, q]);
  });

  it('another row change restarts the wait; leaving makes it due now', () => {
    const m = new RedoMachine();
    m.onSpeakerChange(P, 'row', 0);
    m.onSpeakerChange(P, 'row', 15_000);
    expect(m.state(P)).toMatchObject({ kind: 'scheduled', dueAt: 35_000 });
    m.leave(P, 16_000);
    expect(m.state(P)).toMatchObject({ kind: 'scheduled', dueAt: 16_000 });
    expect(m.due(16_000)).toEqual([P]);
  });

  it('declined stays declined; running ignores changes; finished is idle again', () => {
    const m = new RedoMachine();
    m.onSpeakerChange(P, 'batch', 0);
    m.decline(P);
    expect(m.onSpeakerChange(P, 'batch', 5)).toEqual({ kind: 'declined' });
    m.leave(P, 6);
    expect(m.state(P)).toEqual({ kind: 'declined' });

    const r = new RedoMachine();
    r.started(P);
    expect(r.running(P)).toBe(true);
    expect(r.onSpeakerChange(P, 'row', 0)).toEqual({ kind: 'running', abortable: true });
    r.writing(P);
    expect(r.state(P)).toEqual({ kind: 'running', abortable: false });
    r.finished(P);
    expect(r.state(P)).toEqual({ kind: 'idle' });
    expect(r.running(P)).toBe(false);
  });

  it('drop clears a scheduled run but keeps a decline', () => {
    const m = new RedoMachine();
    m.onSpeakerChange(P, 'row', 0);
    m.drop(P);
    expect(m.state(P)).toEqual({ kind: 'idle' });
    m.decline(P);
    m.drop(P);
    expect(m.state(P)).toEqual({ kind: 'declined' });
  });
});
