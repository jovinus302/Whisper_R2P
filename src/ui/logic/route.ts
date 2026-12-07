export type MeetingTab = 'summary' | 'transcript' | 'gpt' | 'ask';
export type Route =
  | { screen: 'home'; query: string; project: string | null; kind: string | null } // project: null = 전체, UNSORTED_PROJECT = 미분류; kind: null = 전체
  | { screen: 'meeting'; path: string; tab: MeetingTab }
  | { screen: 'project'; name: string; kind?: string | null }
  | { screen: 'glossary' }
  | { screen: 'radar' }
  | { screen: 'people' };

export const HOME: Route = { screen: 'home', query: '', project: null, kind: null };

export const TAB_LABELS: Record<MeetingTab, string> = { summary: '요약', transcript: '전사', gpt: 'GPT', ask: '질문' };
const TAB_ORDER: readonly MeetingTab[] = ['summary', 'transcript', 'gpt', 'ask'];
export const ENABLED_TABS: readonly MeetingTab[] = ['summary', 'transcript', 'gpt', 'ask'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates unknown persisted state; anything invalid -> HOME; an unknown or disabled tab -> 'summary'. */
export function parseRoute(v: unknown): Route {
  if (!isRecord(v)) return HOME;
  if (v.screen === 'home') {
    return {
      screen: 'home',
      query: typeof v.query === 'string' ? v.query : '',
      project: typeof v.project === 'string' && v.project !== '' ? v.project : null,
      kind: typeof v.kind === 'string' && v.kind !== '' ? v.kind : null,
    };
  }
  if (v.screen === 'meeting') {
    if (typeof v.path !== 'string' || v.path === '') return HOME;
    const tab = TAB_ORDER.find((t) => t === v.tab && ENABLED_TABS.includes(t)) ?? 'summary';
    return { screen: 'meeting', path: v.path, tab };
  }
  if (v.screen === 'project') {
    if (typeof v.name !== 'string' || v.name === '') return HOME;
    return typeof v.kind === 'string' && v.kind !== '' ? { screen: 'project', name: v.name, kind: v.kind } : { screen: 'project', name: v.name };
  }
  if (v.screen === 'glossary') return { screen: 'glossary' };
  if (v.screen === 'radar') return { screen: 'radar' };
  if (v.screen === 'people') return { screen: 'people' };
  return HOME;
}

export function sameRoute(a: Route, b: Route): boolean {
  if (a.screen === 'home' && b.screen === 'home') return a.query === b.query && a.project === b.project && a.kind === b.kind;
  if (a.screen === 'meeting' && b.screen === 'meeting') return a.path === b.path && a.tab === b.tab;
  if (a.screen === 'project' && b.screen === 'project') return a.name === b.name && (a.kind ?? null) === (b.kind ?? null);
  if (a.screen === 'glossary' && b.screen === 'glossary') return true;
  if (a.screen === 'radar' && b.screen === 'radar') return true;
  if (a.screen === 'people' && b.screen === 'people') return true;
  return false;
}

export function routeKey(r: Route): string {
  switch (r.screen) {
    case 'home':
      return 'home';
    case 'meeting':
      return `meeting:${r.path}`;
    case 'project':
      return `project:${r.name}`;
    case 'glossary':
      return 'glossary';
    case 'radar':
      return 'radar';
    case 'people':
      return 'people';
  }
}

export interface TabState {
  tab: MeetingTab;
  label: string;
  enabled: boolean;
  reason: string | null;
}

export function tabStates(o: { hasTranscript: boolean }): TabState[] {
  return TAB_ORDER.filter((t) => ENABLED_TABS.includes(t)).map((tab) => {
    const noTranscript = tab === 'transcript' && !o.hasTranscript;
    return { tab, label: TAB_LABELS[tab], enabled: !noTranscript, reason: noTranscript ? '전사 노트가 없습니다' : null };
  });
}
