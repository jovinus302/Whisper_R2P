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
