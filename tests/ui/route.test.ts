import { describe, expect, it } from 'vitest';
import { ENABLED_TABS, HOME, parseRoute, routeKey, sameRoute, tabStates } from '../../src/ui/logic/route';

describe('parseRoute', () => {
  it('falls back to HOME for anything invalid', () => {
    expect(parseRoute(null)).toEqual(HOME);
    expect(parseRoute('home')).toEqual(HOME);
    expect(parseRoute({})).toEqual(HOME);
    expect(parseRoute({ screen: 'meeting' })).toEqual(HOME);
    expect(parseRoute({ screen: 'meeting', path: '' })).toEqual(HOME);
    expect(parseRoute({ screen: 'project', name: '' })).toEqual(HOME);
    expect(parseRoute({ screen: 'nope' })).toEqual(HOME);
  });

  it('round-trips each valid screen', () => {
    const home = { screen: 'home', query: '알파 일정', project: '알파', kind: null } as const;
    const meeting = { screen: 'meeting', path: 'R2P/Meetings/a.md', tab: 'summary' } as const;
    const project = { screen: 'project', name: '알파' } as const;
    for (const r of [home, meeting, project]) expect(parseRoute(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it('normalises home fields', () => {
    expect(parseRoute({ screen: 'home' })).toEqual({ screen: 'home', query: '', project: null, kind: null });
    expect(parseRoute({ screen: 'home', query: 3, project: '' })).toEqual({ screen: 'home', query: '', project: null, kind: null });
    expect(parseRoute({ screen: 'home', kind: '팀장 리뷰' })).toMatchObject({ kind: '팀장 리뷰' });
    expect(parseRoute({ screen: 'home', kind: 3 })).toMatchObject({ kind: null });
  });

  it('unknown or not yet enabled tab becomes summary', () => {
    expect(parseRoute({ screen: 'meeting', path: 'a.md', tab: 'bogus' })).toMatchObject({ tab: 'summary' });
    expect(ENABLED_TABS).toEqual(['summary', 'transcript', 'gpt', 'ask']);
    expect(parseRoute({ screen: 'meeting', path: 'a.md', tab: 'gpt' })).toMatchObject({ tab: 'gpt' });
    expect(parseRoute({ screen: 'meeting', path: 'a.md', tab: 'ask' })).toMatchObject({ tab: 'ask' });
    expect(parseRoute({ screen: 'meeting', path: 'a.md', tab: 'transcript' })).toMatchObject({ tab: 'transcript' });
  });
});

describe('sameRoute / routeKey', () => {
  it('compares by the documented fields', () => {
    expect(sameRoute(HOME, { screen: 'home', query: '', project: null, kind: null })).toBe(true);
    expect(sameRoute(HOME, { screen: 'home', query: 'a', project: null, kind: null })).toBe(false);
    expect(sameRoute({ screen: 'meeting', path: 'a', tab: 'summary' }, { screen: 'meeting', path: 'a', tab: 'summary' })).toBe(true);
    expect(sameRoute({ screen: 'meeting', path: 'a', tab: 'summary' }, { screen: 'meeting', path: 'b', tab: 'summary' })).toBe(false);
    expect(sameRoute({ screen: 'project', name: 'x' }, { screen: 'project', name: 'x' })).toBe(true);
    expect(sameRoute(HOME, { screen: 'project', name: 'x' })).toBe(false);
  });

  it('builds scroll keys', () => {
    expect(routeKey(HOME)).toBe('home');
    expect(routeKey({ screen: 'meeting', path: 'a.md', tab: 'summary' })).toBe('meeting:a.md');
    expect(routeKey({ screen: 'project', name: '알파' })).toBe('project:알파');
  });
});

describe('tabStates', () => {
  it('lists only enabled tabs, transcript disabled without a transcript note', () => {
    const t = tabStates({ hasTranscript: false });
    expect(t.map((x) => x.tab)).toEqual([...ENABLED_TABS]);
    const tr = t.find((x) => x.tab === 'transcript');
    if (tr) expect(tr).toMatchObject({ enabled: false, reason: '전사 노트가 없습니다' });
    expect(t[0]).toMatchObject({ tab: 'summary', label: '요약', enabled: true, reason: null });
  });
});

describe('glossary route', () => {
  it('parses, compares and keys', () => {
    expect(parseRoute({ screen: 'glossary' })).toEqual({ screen: 'glossary' });
    expect(sameRoute({ screen: 'glossary' }, { screen: 'glossary' })).toBe(true);
    expect(sameRoute({ screen: 'glossary' }, HOME)).toBe(false);
    expect(routeKey({ screen: 'glossary' })).toBe('glossary');
  });
});

describe('radar route', () => {
  it('parses, compares and keys', () => {
    expect(parseRoute({ screen: 'radar' })).toEqual({ screen: 'radar' });
    expect(sameRoute({ screen: 'radar' }, { screen: 'radar' })).toBe(true);
    expect(sameRoute({ screen: 'radar' }, { screen: 'glossary' })).toBe(false);
    expect(routeKey({ screen: 'radar' })).toBe('radar');
  });
});

describe('people route', () => {
  it('parses, compares and keys', () => {
    expect(parseRoute({ screen: 'people' })).toEqual({ screen: 'people' });
    expect(sameRoute({ screen: 'people' }, { screen: 'people' })).toBe(true);
    expect(sameRoute({ screen: 'people' }, { screen: 'glossary' })).toBe(false);
    expect(routeKey({ screen: 'people' })).toBe('people');
  });
});
