import { DataAdapter, normalizePath } from 'obsidian';
import type { JobFileIO } from '../jobs/store';

/** JobFileIO backed by Obsidian's `app.vault.adapter` (works on desktop and mobile; text only). */
export function adapterJobIO(adapter: DataAdapter): JobFileIO {
  const mkdirp = async (folder: string): Promise<void> => {
    const parts = normalizePath(folder).split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (!(await adapter.exists(cur))) await adapter.mkdir(cur);
    }
  };
  return {
    async read(path) {
      const p = normalizePath(path);
      return (await adapter.exists(p)) ? adapter.read(p) : null;
    },
    async write(path, content) {
      await adapter.write(normalizePath(path), content);
    },
    async rename(from, to) {
      const t = normalizePath(to);
      if (await adapter.exists(t)) await adapter.remove(t);
      await adapter.rename(normalizePath(from), t);
    },
    async remove(path) {
      const p = normalizePath(path);
      if (await adapter.exists(p)) await adapter.remove(p);
    },
    async list(folder) {
      const f = normalizePath(folder);
      if (!(await adapter.exists(f))) return [];
      return (await adapter.list(f)).files;
    },
    mkdirp,
  };
}
