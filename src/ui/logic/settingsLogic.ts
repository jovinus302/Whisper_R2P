export interface Option {
  value: string;
  label: string;
}

/** Value of the "type it yourself" entry of a model dropdown. */
export const CUSTOM = '__custom__';

/**
 * Dropdown options for a model field: the fetched models (sorted, deduplicated), the current value when it is missing
 * from the list (marked), the default marked `(기본)`, and a last `직접 입력…` entry. A null or empty list gives [] (the
 * caller then shows only the text field).
 */
export function modelOptions(models: string[] | null, current: string, def: string): Option[] {
  if (!models || models.length === 0) return [];
  const ids = [...new Set(models)].sort();
  const label = (id: string): string => (id === def ? `${id} (기본)` : id);
  const out: Option[] = ids.map((id) => ({ value: id, label: label(id) }));
  if (current !== '' && !ids.includes(current)) out.unshift({ value: current, label: `${current} (목록에 없음)` });
  out.push({ value: CUSTOM, label: '직접 입력…' });
  return out;
}

export type NumberCheck = { ok: true; value: number } | { ok: false; error: string };

export function parseNumberField(text: string, o: { min: number; max: number; integer?: boolean; unit?: string }): NumberCheck {
  const t = text.trim().replace(/,/g, '');
  if (t === '' || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return { ok: false, error: '숫자를 입력해 주세요.' };
  const n = Number(t);
  if (!Number.isFinite(n)) return { ok: false, error: '숫자를 입력해 주세요.' };
  if (o.integer && !Number.isInteger(n)) return { ok: false, error: '정수로 입력해 주세요.' };
  const u = o.unit ?? '';
  if (n < o.min) return { ok: false, error: `${o.min}${u} 이상이어야 합니다.` };
  if (n > o.max) return { ok: false, error: `${o.max}${u} 이하여야 합니다.` };
  return { ok: true, value: n };
}

/** 1 MB = 1,000,000 bytes (the 20,000,000 default shows as 20), one decimal at most. */
export function bytesToMb(b: number): number {
  return Math.round(b / 100_000) / 10;
}

export function mbToBytes(mb: number): number {
  return Math.round(mb * 1_000_000);
}

export interface SetupStep {
  id: 'connect' | 'check' | 'upload';
  label: string;
  done: boolean;
}

/** Checklist of the first-run card. */
export function setupSteps(
  s: { transcribe: { baseUrl: string; apiKey: string }; llm: { baseUrl: string; apiKey: string } },
  testedOk: boolean,
): SetupStep[] {
  const filled = (c: { baseUrl: string; apiKey: string }): boolean => c.baseUrl.trim() !== '' && c.apiKey.trim() !== '';
  const connected = filled(s.transcribe) && filled(s.llm);
  return [
    { id: 'connect', label: '서버 주소와 API 키 입력', done: connected },
    { id: 'check', label: '연결 확인', done: connected && testedOk },
    { id: 'upload', label: '홈 화면에서 녹음 올리기', done: false },
  ];
}

export const LANGUAGE_OPTIONS: readonly Option[] = [
  { value: 'ko', label: '한국어 (ko)' },
  { value: 'en', label: 'English (en)' },
  { value: 'ja', label: '日本語 (ja)' },
  { value: 'zh', label: '中文 (zh)' },
];

/** Plain-Korean result line of a successful connection check. */
export function connectionOk(modelCount: number): string {
  return modelCount > 0 ? `연결되었습니다. 사용할 수 있는 모델 ${modelCount}개를 확인했습니다.` : '연결되었습니다. 모델 목록은 비어 있습니다.';
}
