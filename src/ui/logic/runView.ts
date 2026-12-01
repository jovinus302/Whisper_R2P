import { formatDuration } from './progress';
import type { RunOutcome, RunSnapshot } from './runTypes';

export { gapNote, gapNotes } from './transcriptRows';

export const BACKGROUND_WAIT_TEXT = '앱이 백그라운드로 가서 잠시 멈췄습니다. 돌아오면 이어서 처리합니다';

/** One status line, e.g. '전사 중 · 구간 3/5'. */
export function statusText(s: RunSnapshot): string {
  if (s.phase === 'cancelling') return '취소하는 중 — 진행 중인 단계가 끝나면 멈춥니다';
  if (s.phase === 'finished') return outcomeHeadline(s.outcome);
  if (s.waitingBackground) return BACKGROUND_WAIT_TEXT;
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
      return '노트 저장 중';
  }
}

/** '약 4분 남음' or '남은 시간 계산 중'. */
export function etaText(s: Pick<RunSnapshot, 'remainingSec'>): string {
  return s.remainingSec === null ? '남은 시간 계산 중' : `${formatDuration(s.remainingSec)} 남음`;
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
