// Minimal runtime stand-in for the `obsidian` package (types only on npm) used by unit tests via a vitest alias.
export class TAbstractFile {
  path = '';
}
export class TFile extends TAbstractFile {}
export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}
export class App {}
export const normalizePath = (p: string): string => p.split(String.fromCharCode(92)).join('/');
