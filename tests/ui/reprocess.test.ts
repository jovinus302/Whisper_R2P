import { describe, expect, it } from 'vitest';
import { duplicateChoices, lockedChoices } from '../../src/ui/logic/reprocess';

describe('reprocess choices', () => {
  it('duplicate: open, update in place, separate copy; allowGaps is kept', () => {
    const c = duplicateChoices({ allowGaps: true });
    expect(c.map((x) => x.text)).toEqual(['기존 노트 열기', '기존 노트 갱신', '별도 사본으로 저장']);
    expect(c[0].options).toBeNull();
    expect(c[1].options).toEqual({ allowGaps: true, allowDuplicate: true, duplicateMode: 'update' });
    expect(c[2].options).toMatchObject({ allowDuplicate: true, duplicateMode: 'copy' });
  });

  it('locked: overwrite only through the explicit button', () => {
    const c = lockedChoices({});
    expect(c.map((x) => x.text)).toEqual(['기존 노트 열기', '그래도 갱신', '별도 사본으로 저장']);
    expect(c[1].options).toMatchObject({ overwriteReviewed: true, duplicateMode: 'update' });
    expect(c[2].options?.overwriteReviewed).toBeUndefined();
  });
});
