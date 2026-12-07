import type { KindDecision, ProjectChoice } from '../../vault';
import { formatDuration } from './progress';
import type { OutageView, RunOutcome, RunSnapshot } from './runTypes';

export { gapNote, gapNotes } from './transcriptRows';

export const BACKGROUND_WAIT_TEXT = '앱이 백그라운드로 가서 잠시 멈췄습니다. 돌아오면 이어서 처리합니다';

/** '45초', '2분', '1분 30초'. */
export function countdownText(sec: number): string {
  const s = Math.max(0, Math.ceil(Number.isFinite(sec) ? sec : 0));
  if (s < 60) return `${s}초`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r === 0 ? `${m}분` : `${m}분 ${r}초`;
  }
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return m === 0 ? `${h}시간` : `${h}시간 ${m}분`;
}

/** What went wrong while waiting, e.g. '서버가 일시적으로 응답하지 않습니다 (503)'. */
function outageCause(o: OutageView): string {
  const code = o.status !== null ? ` (${o.status})` : '';
  if (o.kind === 'network') return '서버에 연결하지 못했습니다';
  if (o.kind === 'rate_limited') return `서버가 요청을 잠시 제한하고 있습니다${code}`;
  return `서버가 일시적으로 응답하지 않습니다${code}`;
}

/** The waiting line: '서버가 일시적으로 응답하지 않습니다 (503). 2분 뒤 자동으로 다시 시도합니다 · 3번째 시도'. */
export function outageText(o: OutageView): string {
  const nth = `${o.attempt}번째 시도`;
  if (o.paused) return `${outageCause(o)}. 앱으로 돌아오면 바로 다시 시도합니다 · ${nth}`;
  if (o.probing || o.retryInSec <= 0) return `${outageCause(o)}. 서버 상태를 확인하는 중입니다 · ${nth}`;
  return `${outageCause(o)}. ${countdownText(o.retryInSec)} 뒤 자동으로 다시 시도합니다 · ${nth}`;
}

/** One status line, e.g. '전사 중 · 구간 3/5'. */
export function statusText(s: RunSnapshot): string {
  if (s.phase === 'cancelling') return '취소하는 중 — 진행 중인 단계가 끝나면 멈춥니다';
  if (s.phase === 'finished') return outcomeHeadline(s.outcome);
  if (s.outage) return outageText(s.outage);
  if (s.waitingBackground) return BACKGROUND_WAIT_TEXT;
  if (s.stage === 'speakers' && s.phase === 'running') {
    return s.voice && s.voice.total > 0 ? `화자 맞추는 중 (${Math.min(s.voice.done, s.voice.total)}/${s.voice.total})` : '화자 맞추는 중 (목소리 모델 준비)';
  }
  switch (s.step) {
    case 'split':
      return '녹음 파일 확인·분할 중';
    case 'transcribe': {
      const base = s.segmentCount > 0 ? `전사 중 · 구간 ${Math.min(s.segmentIndex + 1, s.segmentCount)}/${s.segmentCount}` : '전사 준비 중';
      return s.note === 'retry' ? `${base} · 다시 시도 중` : s.note === 'split' ? `${base} · 구간을 나눠 다시 처리 중` : base;
    }
    case 'summarize':
      return '내용 정리 중 (보통 1~2분)';
    case 'save':
      return s.stage === 'review' ? '리뷰 신호 분석 중' : '노트 저장 중';
  }
}

/** '약 4분 남음' or '남은 시간 계산 중'. */
export function etaText(s: Pick<RunSnapshot, 'remainingSec'>): string {
  return s.remainingSec === null ? '남은 시간 계산 중' : `${formatDuration(s.remainingSec)} 남음`;
}

/** Shown when the automatic retrying ran out of time (partial or error outcome). */
export function outageGaveUpText(minutes: number): string {
  return `서버가 ${minutes}분 동안 계속 응답하지 않아 자동 재시도를 멈췄습니다. 서버가 복구되면 “이어서 처리”로 계속할 수 있고, 끝난 구간은 다시 하지 않습니다.`;
}

export function outcomeHeadline(o: RunOutcome | null): string {
  if (!o) return '';
  switch (o.type) {
    case 'done':
      return o.reprocessed === 'update' ? '기존 노트를 새 결과로 고쳤습니다' : '회의 노트를 만들었습니다';
    case 'duplicate':
      return '이미 처리한 녹음입니다.';
    case 'locked':
      return '검토 완료로 표시된 노트라 바꾸지 않았습니다.';
    case 'partial':
      return `${o.failed.length}개 구간을 전사하지 못했습니다 (${o.failed.map((f) => `구간 ${f.index + 1}`).join(', ')}).`;
    case 'cancelled':
      return '중단했습니다. 노트는 저장하지 않았습니다.';
    case 'aborted':
      return '구간 설정이 바뀌어 작업을 멈췄습니다.';
    case 'error':
      return '처리하지 못했습니다.';
  }
}

export const BACKGROUND_HINT_MOBILE =
  '처리하는 동안 Obsidian을 화면에 켜 두세요. 다른 앱으로 전환하면 처리가 멈출 수 있습니다. 멈췄다면 Obsidian으로 돌아와 홈 화면의 “이어서 처리”를 누르면 끝난 구간은 건너뛰고 이어서 합니다.';
export const BACKGROUND_HINT_DESKTOP = '이 화면을 벗어나거나 창을 닫아도 백그라운드에서 계속 처리합니다.';

export function hiddenBanner(hiddenSec: number): string {
  return `앱이 백그라운드에 있던 ${formatDuration(hiddenSec)} 동안 처리가 멈췄을 수 있습니다. 진행이 없으면 중단한 뒤 이어서 처리해 주세요.`;
}

/** The meeting-kind line of the done card (null decision = the feature is off: no line). */
export function kindOutcomeText(d: KindDecision | null): string | null {
  if (d === null) return null;
  switch (d.method) {
    case 'rule':
      return `유형: ${d.kind} (자동 · ${d.reason})`;
    case 'fallback-rule':
      return `유형: ${d.kind} (자동 · ${d.reason})`;
    case 'llm':
      return `유형: ${d.kind} (자동 · AI 판단)`;
    case 'manual':
      return `유형: ${d.kind} (직접 지정)`;
    case 'kept':
      return `유형: ${d.kind} (직접 지정한 값 유지)`;
    case 'none':
      return d.kind === null ? '유형: 미지정 (판단 보류)' : `유형: ${d.kind} (판단 보류 · 기존 값 유지)`;
  }
}

/** The project line of the done card. */
export function projectOutcomeText(c: ProjectChoice): string {
  if (c.project === 'Unsorted') return `프로젝트: 미분류${c.suggestedProject ? ` · 추천: ${c.suggestedProject}` : ''}`;
  if (c.autoCreated) return `프로젝트: ${c.project} (자동 · 새로 만듦)`;
  if (c.method === 'llm') return `프로젝트: ${c.project} (자동)`;
  return `프로젝트: ${c.project}`;
}

/** Done card: the summary was made under unnamed speakers. */
export function speakersPendingText(n: number, autoRedo: boolean): string {
  return `화자 ${n}명이 아직 이름 없이 요약됐습니다. ${autoRedo ? '화자 이름을 지정하면 요약을 한 번 다시 만듭니다.' : '화자 이름을 지정한 뒤 요약 탭에서 다시 만들 수 있습니다.'}`;
}
