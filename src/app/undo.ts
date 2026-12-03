/**
 * Byte-level undo for note edits: a vault wrapper that snapshots every file before its first write, and a restore that
 * only touches files still holding exactly what was written.
 */
import type { VaultAdapter } from '../types';
import { serialMeetingOp } from './assignProject';

export interface UndoFile {
  path: string;
  /** Text before the first write; null = the file did not exist (or could not be read, then it is not undoable). */
  before: string | null;
  /** Text of the latest write. */
  after: string;
}

export interface UndoRecord {
  label: string;
  files: UndoFile[];
  /** Paths moved to the trash (reported, never restored). */
  trashed: string[];
  /** The change was too big to keep a snapshot. */
  tooLarge: boolean;
  createdAt: number;
}

export const MAX_UNDO_BYTES = 20_000_000;

interface Slot {
  path: string;
  before: string | null;
  after: string;
  undoable: boolean;
}

export function recordingVault(inner: VaultAdapter): { vault: VaultAdapter; take(label: string, now: number): UndoRecord } {
  const slots = new Map<string, Slot>();
  const trashed: string[] = [];
  const vault: VaultAdapter = {
    read: (p) => inner.read(p),
    exists: (p) => inner.exists(p),
    list: (f) => inner.list(f),
    mkdirp: (f) => inner.mkdirp(f),
    async write(path, content) {
      let slot = slots.get(path);
      if (!slot) {
        let before: string | null = null;
        let undoable = true;
        try {
          before = await inner.read(path);
        } catch {
          undoable = false;
        }
        slot = { path, before, after: '', undoable };
        slots.set(path, slot);
      }
      await inner.write(path, content);
      slot.after = content;
    },
  };
  const innerTrash = inner.trash;
  if (innerTrash) {
    vault.trash = async (path) => {
      await innerTrash.call(inner, path);
      trashed.push(path);
    };
  }
  return {
    vault,
    take(label, now) {
      const files: UndoFile[] = [];
      let bytes = 0;
      for (const s of slots.values()) {
        if (!s.undoable) continue;
        bytes += (s.before?.length ?? 0) + s.after.length;
        files.push({ path: s.path, before: s.before, after: s.after });
      }
      if (bytes > MAX_UNDO_BYTES) return { label, files: [], trashed: [...trashed], tooLarge: true, createdAt: now };
      return { label, files, trashed: [...trashed], tooLarge: false, createdAt: now };
    },
  };
}

/**
 * `undoRecorded` inside the meeting-op queue, so it never interleaves with a backfill, a term fix or an assistant run
 * that writes the same project note, pack or index. `undoRecorded` calls no other serial op (no deadlock).
 */
export function undoRecordedSerial(
  vault: VaultAdapter,
  rec: UndoRecord,
): Promise<{ restored: string[]; skipped: { path: string; reason: string }[] }> {
  return serialMeetingOp(() => undoRecorded(vault, rec));
}

export async function undoRecorded(
  vault: VaultAdapter,
  rec: UndoRecord,
): Promise<{ restored: string[]; skipped: { path: string; reason: string }[] }> {
  const restored: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  for (const f of [...rec.files].reverse()) {
    try {
      const cur = await vault.read(f.path);
      if (cur !== f.after) {
        skipped.push({ path: f.path, reason: '그 사이 다른 변경이 있어 되돌리지 않았습니다' });
        continue;
      }
      if (f.before === null) {
        if (vault.trash) {
          await vault.trash(f.path);
          restored.push(f.path);
        } else {
          skipped.push({ path: f.path, reason: '새로 만든 파일이라 남겨 두었습니다' });
        }
        continue;
      }
      await vault.write(f.path, f.before);
      restored.push(f.path);
    } catch (e) {
      skipped.push({ path: f.path, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  for (const p of rec.trashed) skipped.push({ path: p, reason: '휴지통으로 옮긴 파일은 되돌리지 않습니다' });
  return { restored, skipped };
}
