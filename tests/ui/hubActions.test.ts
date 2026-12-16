import { describe, expect, it } from 'vitest';
import { hubActions, keysReady, type HubContext } from '../../src/ui/logic/hubActions';

const base = (over: Partial<HubContext> = {}): HubContext => ({
  keys: { transcribe: true, llm: true },
  meeting: null,
  running: null,
  unfinished: [],
  pendingRoundTrip: null,
  ...over,
});
const meeting = (hasTranscript = true, unnamed: number | null = null) => ({ path: 'Meetings/a.md', title: '주간 회의', hasTranscript, unnamedSpeakers: unnamed });
const find = (ctx: HubContext, id: string) => hubActions(ctx).find((a) => a.id === id);

describe('hubActions', () => {
  it('no keys: settings first and primary, recording disabled with a reason', () => {
    const list = hubActions(base({ keys: { transcribe: false, llm: false } }));
    expect(list[0]).toMatchObject({ id: 'open-settings', section: 'now', primary: true });
    expect(list.filter((a) => a.id === 'open-settings')).toHaveLength(1);
    expect(find(base({ keys: { transcribe: false, llm: false } }), 'process-recording')).toMatchObject({ enabled: false, disabledReason: 'API 키가 필요합니다' });
  });

  it('meeting with transcript: documented order and enabled', () => {
    const list = hubActions(base({ meeting: meeting() }));
    expect(list.filter((a) => a.section === 'meeting').map((a) => a.id)).toEqual(['gpt-send', 'gpt-paste', 'name-speakers', 'ask', 'copy-part']);
    expect(list.filter((a) => a.section === 'meeting').every((a) => a.enabled)).toBe(true);
    expect(list.at(-1)?.id).toBe('open-settings');
    expect(find(base({ meeting: meeting() }), 'process-recording')?.primary).toBeUndefined();
  });

  it('no transcript disables name-speakers and copy-part', () => {
    const ctx = base({ meeting: meeting(false) });
    expect(find(ctx, 'name-speakers')).toMatchObject({ enabled: false, disabledReason: '전사 노트가 없습니다' });
    expect(find(ctx, 'copy-part')?.enabled).toBe(false);
  });

  it('badge for unnamed speakers', () => {
    expect(find(base({ meeting: meeting(true, 2) }), 'name-speakers')?.badge).toBe('이름 없는 화자 2명');
    expect(find(base({ meeting: meeting(true, 0) }), 'name-speakers')?.badge).toBeUndefined();
  });

  it('running: show-progress first, recording disabled', () => {
    const ctx = base({ running: { statusText: '전사 중', etaText: '약 4분 남음' } });
    expect(hubActions(ctx)[0]).toMatchObject({ id: 'show-progress', primary: true, desc: '전사 중 · 약 4분 남음' });
    expect(find(ctx, 'process-recording')).toMatchObject({ enabled: false, disabledReason: '다른 작업을 처리하는 중입니다' });
  });

  it('pending round trip for this meeting makes gpt-paste primary', () => {
    const here = base({ meeting: meeting(), pendingRoundTrip: { meetingPath: 'Meetings/a.md', minutesAgo: 3, kindLabel: '정리본' } });
    expect(find(here, 'gpt-paste')).toMatchObject({ primary: true, desc: '3분 전에 정리본을(를) 보냈습니다' });
    const other = base({ meeting: meeting(), pendingRoundTrip: { meetingPath: 'Meetings/b.md', minutesAgo: 3, kindLabel: '정리본' } });
    expect(find(other, 'gpt-paste')?.primary).toBeUndefined();
  });

  it('caps unfinished jobs at 3', () => {
    const unfinished = [1, 2, 3, 4, 5].map((i) => ({ fingerprint: `f${i}`, fileName: `r${i}.m4a`, done: i, total: 10 }));
    const jobs = hubActions(base({ unfinished })).filter((a) => a.id === 'resume-job');
    expect(jobs).toHaveLength(3);
    expect(jobs[0]).toMatchObject({ fingerprint: 'f1', enabled: true });
  });

  it('open-view is the first item of the new section', () => {
    expect(hubActions(base()).filter((a) => a.section === 'new').map((a) => a.id)).toEqual(['open-view', 'process-recording', 'paste-transcript', 'import-minutes']);
    expect(find(base(), 'open-view')).toMatchObject({ label: '회의 화면 열기', enabled: true });
  });

  it('import-minutes is enabled like paste-transcript', () => {
    expect(find(base(), 'import-minutes')).toMatchObject({ label: '회의록 가져오기', enabled: true });
    expect(find(base(), 'import-minutes')?.enabled).toBe(find(base(), 'paste-transcript')?.enabled);
  });

  it('recording is primary only on an empty hub', () => {
    expect(find(base(), 'process-recording')?.primary).toBe(true);
  });
});

describe('keysReady', () => {
  it('needs both url and key', () => {
    const r = keysReady({ transcribe: { baseUrl: 'https://x', apiKey: ' ' }, llm: { baseUrl: 'https://x', apiKey: 'k' } });
    expect(r).toEqual({ transcribe: false, llm: true });
  });
});
