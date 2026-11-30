import { describe, expect, it } from 'vitest';
import { groupWrittenPaths } from '../../src/ui/logic/written';

describe('groupWrittenPaths', () => {
  const paths = [
    'R2P/Meetings/2026/11/a.md',
    'R2P/Transcripts/2026/11/a.md',
    'R2P/Projects/P/P.md',
    'R2P/People/김하늘.md',
    'R2P/00 Context/Index.md',
  ];
  it('groups by area and drops empty groups', () => {
    const g = groupWrittenPaths(paths, 'R2P');
    expect(g.map((x) => x.label)).toEqual(['회의 노트', '전사 노트', '프로젝트', '인물', '기타']);
    expect(groupWrittenPaths(['R2P/Meetings/x.md'], 'R2P')).toEqual([{ label: '회의 노트', paths: ['R2P/Meetings/x.md'] }]);
  });
  it('works for an empty root', () => {
    expect(groupWrittenPaths(['Meetings/x.md', 'Other.md'], '').map((x) => x.label)).toEqual(['회의 노트', '기타']);
  });
});
