import { describe, expect, it } from 'vitest';
import { MAX_UNDO_BYTES, recordingVault, undoRecorded, undoRecordedSerial } from '../../src/app/undo';
import { meetingOpBusy, serialMeetingOp } from '../../src/app/assignProject';
import { FakeVault } from '../vault/fakeVault';

describe('recordingVault / undoRecorded', () => {
  it('restores two files byte-exact', async () => {
    const v = new FakeVault({ 'a.md': 'A\r\n한글', 'b.md': 'B' });
    const rec = recordingVault(v);
    await rec.vault.write('a.md', 'A2');
    await rec.vault.write('b.md', 'B2');
    const r = rec.take('테스트', 1);
    expect(r.files.map((f) => f.path)).toEqual(['a.md', 'b.md']);
    const u = await undoRecorded(v, r);
    expect(u.skipped).toEqual([]);
    expect(u.restored.sort()).toEqual(['a.md', 'b.md']);
    expect(v.get('a.md')).toBe('A\r\n한글');
    expect(v.get('b.md')).toBe('B');
  });

  it('skips a file changed after the write', async () => {
    const v = new FakeVault({ 'a.md': 'A', 'b.md': 'B' });
    const rec = recordingVault(v);
    await rec.vault.write('a.md', 'A2');
    await rec.vault.write('b.md', 'B2');
    v.files.set('a.md', 'someone else');
    const u = await undoRecorded(v, rec.take('x', 1));
    expect(u.skipped).toEqual([{ path: 'a.md', reason: '그 사이 다른 변경이 있어 되돌리지 않았습니다' }]);
    expect(v.get('a.md')).toBe('someone else');
    expect(v.get('b.md')).toBe('B');
  });

  it('trashes a created file, or keeps it without a trash', async () => {
    const v = new FakeVault({});
    const rec = recordingVault(v);
    await rec.vault.write('n.md', 'new');
    const r = rec.take('x', 1);
    expect(r.files[0].before).toBeNull();
    const u = await undoRecorded(v, r);
    expect(u.restored).toEqual(['n.md']);
    expect(v.trashed).toEqual(['n.md']);
    expect(v.files.has('n.md')).toBe(false);

    const plain = new FakeVault({});
    const noTrash = {
      read: (p: string) => plain.read(p),
      write: (p: string, c: string) => plain.write(p, c),
      exists: (p: string) => plain.exists(p),
      list: (p: string) => plain.list(p),
      mkdirp: (p: string) => plain.mkdirp(p),
    };
    const rec2 = recordingVault(noTrash);
    expect(rec2.vault.trash).toBeUndefined();
    await rec2.vault.write('m.md', 'new');
    const u2 = await undoRecorded(noTrash, rec2.take('x', 1));
    expect(u2.skipped).toEqual([{ path: 'm.md', reason: '새로 만든 파일이라 남겨 두었습니다' }]);
    expect(plain.get('m.md')).toBe('new');
  });

  it('keeps the first before and the last after of repeated writes', async () => {
    const v = new FakeVault({ 'a.md': 'A' });
    const rec = recordingVault(v);
    await rec.vault.write('a.md', 'A1');
    await rec.vault.write('a.md', 'A2');
    const r = rec.take('x', 5);
    expect(r.files).toEqual([{ path: 'a.md', before: 'A', after: 'A2' }]);
    expect(r.createdAt).toBe(5);
    await undoRecorded(v, r);
    expect(v.get('a.md')).toBe('A');
  });

  it('reports trashed paths and never restores them', async () => {
    const v = new FakeVault({ 'a.md': 'A' });
    const rec = recordingVault(v);
    await rec.vault.trash?.('a.md');
    const r = rec.take('x', 1);
    expect(r.trashed).toEqual(['a.md']);
    const u = await undoRecorded(v, r);
    expect(u.skipped).toEqual([{ path: 'a.md', reason: '휴지통으로 옮긴 파일은 되돌리지 않습니다' }]);
  });

  it('gives up on huge changes', async () => {
    const v = new FakeVault({ 'a.md': 'A' });
    const rec = recordingVault(v);
    await rec.vault.write('a.md', 'x'.repeat(MAX_UNDO_BYTES + 1));
    const r = rec.take('x', 1);
    expect(r.tooLarge).toBe(true);
    expect(r.files).toEqual([]);
  });

  it('a failed read before the first write makes the file not undoable', async () => {
    const v = new FakeVault({ 'a.md': 'A' });
    const origRead = v.read.bind(v);
    v.read = async (p: string) => {
      if (p === 'a.md') throw new Error('unreadable');
      return origRead(p);
    };
    const rec = recordingVault(v);
    await rec.vault.write('a.md', 'A2');
    expect(rec.take('x', 1).files).toEqual([]);
  });
});

describe('undoRecordedSerial (M6)', () => {
  it('waits for a queued meeting op before it restores', async () => {
    const v = new FakeVault({ 'a.md': 'A' });
    const rec = recordingVault(v);
    await rec.vault.write('a.md', 'A2');
    const r = rec.take('x', 1);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const op = serialMeetingOp(async () => {
      await gate;
      order.push('op');
    });
    const undo = undoRecordedSerial(v, r).then(() => order.push('undo'));
    expect(meetingOpBusy()).toBe(true);
    await Promise.resolve();
    expect(v.get('a.md')).toBe('A2');
    release();
    await op;
    await undo;
    expect(order).toEqual(['op', 'undo']);
    expect(v.get('a.md')).toBe('A');
  });
});
