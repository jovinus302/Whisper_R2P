export type HubActionId =
  | 'open-view'
  | 'open-settings'
  | 'show-progress'
  | 'resume-job'
  | 'process-recording'
  | 'paste-transcript'
  | 'import-minutes'
  | 'gpt-send'
  | 'gpt-paste'
  | 'ask'
  | 'name-speakers'
  | 'copy-part';
export type HubSection = 'now' | 'meeting' | 'new' | 'setup';
export interface HubMeetingInfo {
  path: string;
  title: string;
  hasTranscript: boolean;
  /** null = not loaded yet. */
  unnamedSpeakers: number | null;
}
export interface HubRunInfo {
  statusText: string;
  etaText: string;
}
export interface HubUnfinishedJob {
  fingerprint: string;
  fileName: string;
  done: number;
  total: number;
}
export interface HubPendingRoundTrip {
  meetingPath: string;
  minutesAgo: number;
  kindLabel: string;
}
export interface HubContext {
  keys: { transcribe: boolean; llm: boolean };
  meeting: HubMeetingInfo | null;
  running: HubRunInfo | null;
  unfinished: HubUnfinishedJob[];
  pendingRoundTrip: HubPendingRoundTrip | null;
}
export interface HubAction {
  id: HubActionId;
  section: HubSection;
  label: string;
  desc: string;
  icon: string;
  enabled: boolean;
  disabledReason?: string;
  primary?: boolean;
  badge?: string;
  /** For resume-job. */
  fingerprint?: string;
}

const NEED_KEY = 'API 키가 필요합니다';
const BUSY = '다른 작업을 처리하는 중입니다';

export function keysReady(s: {
  transcribe: { baseUrl: string; apiKey: string };
  llm: { baseUrl: string; apiKey: string };
}): { transcribe: boolean; llm: boolean } {
  const ok = (c: { baseUrl: string; apiKey: string }): boolean => c.baseUrl.trim() !== '' && c.apiKey.trim() !== '';
  return { transcribe: ok(s.transcribe), llm: ok(s.llm) };
}

export function hubActions(ctx: HubContext): HubAction[] {
  const out: HubAction[] = [];
  const { keys, meeting, running, unfinished, pendingRoundTrip } = ctx;
  const noKeysAtAll = !keys.transcribe && !keys.llm;
  const both = keys.transcribe && keys.llm;

  if (noKeysAtAll) {
    out.push({
      id: 'open-settings',
      section: 'now',
      label: '먼저 API 키를 설정하세요',
      desc: '설정에서 서버 주소와 API 키를 입력하면 바로 쓸 수 있습니다.',
      icon: 'key-round',
      enabled: true,
      primary: true,
    });
  }
  if (running) {
    out.push({
      id: 'show-progress',
      section: 'now',
      label: '진행 상황 보기',
      desc: `${running.statusText} · ${running.etaText}`,
      icon: 'loader',
      enabled: true,
      primary: true,
    });
  }
  for (const j of unfinished.slice(0, 3)) {
    const enabled = both && !running;
    out.push({
      id: 'resume-job',
      section: 'now',
      label: `이어서 처리: ${j.fileName}`,
      desc: `${j.total}개 구간 중 ${j.done}개 완료 · 같은 녹음 파일을 다시 고르면 이어서 합니다`,
      icon: 'rotate-ccw',
      enabled,
      disabledReason: enabled ? undefined : running ? BUSY : NEED_KEY,
      fingerprint: j.fingerprint,
    });
  }

  if (meeting) {
    const pendingHere = pendingRoundTrip !== null && pendingRoundTrip.meetingPath === meeting.path;
    out.push({
      id: 'gpt-send',
      section: 'meeting',
      label: 'GPT에 보내기',
      desc: '정리본이나 전사를 복사해 ChatGPT에 물어봅니다',
      icon: 'send',
      enabled: true,
    });
    out.push({
      id: 'gpt-paste',
      section: 'meeting',
      label: 'GPT 답변 붙여넣기',
      desc: pendingRoundTrip && pendingHere
        ? `${pendingRoundTrip.minutesAgo}분 전에 ${pendingRoundTrip.kindLabel}을(를) 보냈습니다`
        : '받은 답변을 저장하고, 어디에 반영할지 조언받습니다',
      icon: 'clipboard-paste',
      enabled: keys.llm,
      disabledReason: keys.llm ? undefined : NEED_KEY,
      primary: pendingHere || undefined,
    });
    const n = meeting.unnamedSpeakers;
    out.push({
      id: 'name-speakers',
      section: 'meeting',
      label: '화자 이름 지정',
      desc: '화자1, 화자2 … 를 실제 이름으로 바꿉니다',
      icon: 'users',
      enabled: meeting.hasTranscript,
      disabledReason: meeting.hasTranscript ? undefined : '전사 노트가 없습니다',
      badge: n !== null && n > 0 ? `이름 없는 화자 ${n}명` : undefined,
    });
    out.push({
      id: 'ask',
      section: 'meeting',
      label: '회의에 대해 질문',
      desc: '플러그인 안에서 바로 AI에게 묻습니다',
      icon: 'message-circle-question',
      enabled: keys.llm,
      disabledReason: keys.llm ? undefined : NEED_KEY,
    });
    out.push({
      id: 'copy-part',
      section: 'meeting',
      label: '전사 일부 복사',
      desc: '시간 범위나 화자를 골라 복사합니다',
      icon: 'scissors',
      enabled: meeting.hasTranscript,
      disabledReason: meeting.hasTranscript ? undefined : '전사 노트가 없습니다',
    });
  }

  out.push({
    id: 'open-view',
    section: 'new',
    label: '회의 화면 열기',
    desc: '회의 목록·요약·전사를 한 화면에서 봅니다',
    icon: 'layout-list',
    enabled: true,
  });
  const recEnabled = both && !running;
  out.push({
    id: 'process-recording',
    section: 'new',
    label: '녹음 처리',
    desc: '녹음 파일(m4a)을 골라 전사하고 회의록을 만듭니다',
    icon: 'mic',
    enabled: recEnabled,
    disabledReason: recEnabled ? undefined : !both ? NEED_KEY : BUSY,
    primary: (!meeting && !running && unfinished.length === 0 && recEnabled) || undefined,
  });
  const pasteEnabled = keys.llm && !running;
  out.push({
    id: 'paste-transcript',
    section: 'new',
    label: '전사문 붙여넣기',
    desc: '클로바노트 등에서 복사한 전사문으로 회의록을 만듭니다',
    icon: 'file-text',
    enabled: pasteEnabled,
    disabledReason: pasteEnabled ? undefined : !keys.llm ? NEED_KEY : BUSY,
  });
  out.push({
    id: 'import-minutes',
    section: 'new',
    label: '회의록 가져오기',
    desc: '다른 곳에서 정리한 회의록을 가져와 결정·할 일을 반영합니다',
    icon: 'file-input',
    enabled: pasteEnabled,
    disabledReason: pasteEnabled ? undefined : !keys.llm ? NEED_KEY : BUSY,
  });

  if (!noKeysAtAll) {
    out.push({ id: 'open-settings', section: 'setup', label: '설정', desc: '서버, 모델, 저장 폴더', icon: 'settings', enabled: true });
  }
  return out;
}
