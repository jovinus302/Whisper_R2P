/** Options the recording modal passes to processRecording that decide how a repeated recording is handled. */
export interface RunOptions {
  allowGaps?: boolean;
  allowDuplicate?: boolean;
  duplicateMode?: 'update' | 'copy';
  overwriteReviewed?: boolean;
}

export interface OutcomeChoice {
  text: string;
  /** Options for the next run; null = open the existing note instead. */
  options: RunOptions | null;
  cta?: boolean;
}

export const DUPLICATE_MESSAGE = '이미 처리한 녹음입니다. 기존 노트를 갱신하거나, 별도 사본으로 저장할 수 있습니다.';
export const LOCKED_MESSAGE = '이 회의 노트는 검토 완료로 표시되어 있어 요약을 바꾸지 않았습니다.';

/** Buttons after a 'duplicate' result: open, update in place (default), or save a separate copy. */
export function duplicateChoices(opts: RunOptions): OutcomeChoice[] {
  return [
    { text: '기존 노트 열기', options: null, cta: true },
    { text: '기존 노트 갱신', options: { ...opts, allowDuplicate: true, duplicateMode: 'update' } },
    { text: '별도 사본으로 저장', options: { ...opts, allowDuplicate: true, duplicateMode: 'copy' } },
  ];
}

/** Buttons after a 'locked' result (note marked reviewed): open, overwrite anyway, or save a copy. */
export function lockedChoices(opts: RunOptions): OutcomeChoice[] {
  return [
    { text: '기존 노트 열기', options: null, cta: true },
    { text: '그래도 갱신', options: { ...opts, allowDuplicate: true, duplicateMode: 'update', overwriteReviewed: true } },
    { text: '별도 사본으로 저장', options: { ...opts, allowDuplicate: true, duplicateMode: 'copy' } },
  ];
}
