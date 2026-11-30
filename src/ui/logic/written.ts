import { vaultPaths } from '../../vault';

export interface WrittenGroup {
  label: string;
  paths: string[];
}

/** Groups written paths by vault area: 회의 노트, 전사 노트, 프로젝트, 인물, 기타. Empty groups are dropped. */
export function groupWrittenPaths(paths: string[], root: string): WrittenGroup[] {
  const p = vaultPaths(root);
  const areas: { label: string; dir: string }[] = [
    { label: '회의 노트', dir: p.meetingsDir },
    { label: '전사 노트', dir: p.transcriptsDir },
    { label: '프로젝트', dir: p.projectsDir },
    { label: '인물', dir: p.peopleDir },
  ];
  const groups: WrittenGroup[] = [...areas.map((a) => ({ label: a.label, paths: [] as string[] })), { label: '기타', paths: [] }];
  for (const path of paths) {
    const i = areas.findIndex((a) => path.startsWith(`${a.dir}/`));
    groups[i === -1 ? areas.length : i].paths.push(path);
  }
  return groups.filter((g) => g.paths.length > 0);
}
