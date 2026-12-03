import { App, TAbstractFile, TFile, TFolder, normalizePath } from 'obsidian';
import type { VaultAdapter } from '../types';

export function obsidianVaultAdapter(app: App): VaultAdapter {
  const vault = app.vault;

  const mkdirp = async (folder: string): Promise<void> => {
    const parts = normalizePath(folder)
      .split('/')
      .filter((p) => p && p !== '.');
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (!vault.getAbstractFileByPath(cur)) await vault.createFolder(cur);
    }
  };

  return {
    async read(path) {
      const f = vault.getAbstractFileByPath(normalizePath(path));
      return f instanceof TFile ? vault.read(f) : null;
    },
    async write(path, content) {
      const p = normalizePath(path);
      const slash = p.lastIndexOf('/');
      if (slash > 0) await mkdirp(p.slice(0, slash));
      const f = vault.getAbstractFileByPath(p);
      if (f instanceof TFile) await vault.modify(f, content);
      else await vault.create(p, content);
    },
    async exists(path) {
      return vault.getAbstractFileByPath(normalizePath(path)) !== null;
    },
    async list(folder) {
      const f = vault.getAbstractFileByPath(normalizePath(folder));
      if (!(f instanceof TFolder)) return [];
      // Files and subfolders (folder paths carry no extension): project listing relies on subfolders.
      return f.children.filter((c) => c instanceof TFile || c instanceof TFolder).map((c) => c.path);
    },
    mkdirp,
    async rmdirIfEmpty(folder) {
      try {
        const f = vault.getAbstractFileByPath(normalizePath(folder));
        if (!(f instanceof TFolder) || f.children.length > 0) return false;
        await vault.adapter.rmdir(f.path, false);
        return true;
      } catch {
        return false;
      }
    },
    async trash(path) {
      const f = vault.getAbstractFileByPath(normalizePath(path));
      if (!f) return;
      const fm = (app as unknown as { fileManager?: { trashFile?: (f: TAbstractFile) => Promise<void> } }).fileManager;
      if (fm && typeof fm.trashFile === 'function') await fm.trashFile(f); // honours the user's deletion setting
      else await vault.trash(f, false); // vault .trash (minAppVersion 1.5.0 may lack trashFile)
    },
  };
}
