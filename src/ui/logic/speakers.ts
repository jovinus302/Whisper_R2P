import type { SpeakerScope } from '../../app/speakers';
import { SPEAKER_LABEL_RE } from '../../vault';

export function isUnnamedLabel(label: string): boolean {
  return SPEAKER_LABEL_RE.test(label.trim());
}

/** Attendees first (frontmatter order), then People notes; dedupe (case-insensitive), drop speaker labels and `exclude`; at most `max` (default 24). */
export function speakerCandidates(attendees: string[], people: string[], o: { exclude?: string[]; max?: number } = {}): string[] {
  const seen = new Set((o.exclude ?? []).map((e) => e.trim().toLowerCase()));
  const out: string[] = [];
  for (const raw of [...attendees, ...people]) {
    const n = raw.trim();
    if (n === '' || isUnnamedLabel(n)) continue;
    const k = n.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(n);
    if (out.length >= (o.max ?? 24)) break;
  }
  return out;
}

export function sharePercent(n: number, total: number): number {
  return total <= 0 ? 0 : Math.round((n / total) * 100);
}

/** Korean confirmation text for renaming one label (merge note when the name is already a speaker of this meeting). */
export function renameConfirmBody(label: string, name: string, currentSpeakers: string[]): string {
  let s = `‘${label}’을(를) ‘${name}’(으)로 바꿉니다. 전사 노트와 회의·프로젝트 노트의 표기가 함께 바뀝니다.`;
  if (currentSpeakers.includes(name)) s += ` ‘${name}’은(는) 이미 이 회의의 화자라서 한 사람으로 합쳐집니다.`;
  return s;
}

export interface ScopeOption {
  scope: SpeakerScope;
  title: string;
  detail: string;
  cta: boolean;
}

/** The three scope choices (fixed order); only 전체 구간 is highlighted. */
export function scopeOptions(o: { label: string; name: string; timeLabel: string; fromHere: number; all: number }): ScopeOption[] {
  return [
    { scope: 'one', title: '이 구간만', detail: `${o.timeLabel} 발언 1개`, cta: false },
    {
      scope: 'fromHere',
      title: '이 구간부터',
      detail: `${o.timeLabel}부터 ‘${o.label}’의 발언 ${o.fromHere}개${o.fromHere === o.all ? ' · 전체 구간과 같음' : ''}`,
      cta: false,
    },
    {
      scope: 'all',
      title: '전체 구간',
      detail: `‘${o.label}’의 발언 ${o.all}개 모두 · 회의·프로젝트 노트 표기도 함께 바뀜`,
      cta: true,
    },
  ];
}

export function scopeChoiceBody(name: string, currentSpeakers: string[]): string {
  let s = '어느 발언을 바꿀까요?';
  if (currentSpeakers.includes(name)) s += `
‘${name}’은(는) 이미 이 회의의 화자라서, 바꾼 발언은 ‘${name}’의 발언이 됩니다.`;
  return s;
}

export function reassignNoticeText(
  label: string,
  name: string,
  r: { scope: SpeakerScope; changed: number[]; notesUntouched: boolean; warnings: string[] },
): string {
  let base: string;
  if (r.changed.length === 0) base = '바꿀 내용이 없습니다.';
  else if (r.notesUntouched && r.scope === 'range') base = `‘${label}’ → ‘${name}’: ${r.changed.length}개 구간을 ‘${name}’(으)로 바꿨습니다. 요약·할 일·결정의 화자 표기는 그대로입니다.`;
  else if (r.notesUntouched) base = `‘${label}’ → ‘${name}’: 발언 ${r.changed.length}개를 바꿨습니다. 요약·할 일·결정의 화자 표기는 그대로입니다.`;
  else base = `화자 이름을 바꿨습니다. ‘${label}’ → ‘${name}’`;
  return r.warnings.length > 0 ? `${base} ${r.warnings.join(' ')}` : base;
}

/** Notice suffix when untouched People notes of replaced names were moved to the trash. */
export function peopleTrashedText(names: string[]): string {
  if (names.length === 0) return '';
  const shown = names.length === 1 ? `‘${names[0]}’` : `‘${names[0]}’ 외 ${names.length - 1}개`;
  return ` 쓰지 않는 인물 노트 ${shown}를 휴지통으로 옮겼습니다.`;
}

/** Confirmation body for a range reassign. */
export function rangeConfirmBody(o: { label: string; name: string; from: string; to: string; count: number }): string {
  return `${o.from} ~ ${o.to} 사이 ‘${o.label}’의 발언 ${o.count}개를 ‘${o.name}’(으)로 바꿉니다. 다른 화자의 발언은 그대로이고, 회의·프로젝트 노트의 표기는 바뀌지 않습니다.`;
}
