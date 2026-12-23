import type { PersonRenamePreview, PersonRenameResult, PersonUsage } from '../../app/people';

export interface PersonRow {
  name: string;
  stub: boolean;
}

export function usageText(u: PersonUsage | null | undefined): string {
  if (!u) return '확인 중…';
  const withUse = u.meetings.filter((m) => m.speaker > 0 || m.attendee);
  if (u.meetings.length === 0) return u.unreadable.length > 0 ? '쓰는 회의 없음 (읽지 못한 회의 있음)' : '쓰는 회의 없음';
  const speaker = u.meetings.filter((m) => m.speaker > 0).length;
  const attendee = u.meetings.filter((m) => m.attendee).length;
  if (withUse.length === 0) return `요약에만 언급 · 회의 ${u.meetings.length}개`;
  return `회의 ${withUse.length}개 · 화자 ${speaker} · 참석자 ${attendee}`;
}

function titles(u: PersonUsage): string {
  const used = u.meetings.filter((m) => m.speaker > 0 || m.attendee);
  const shown = used.slice(0, 2).map((m) => m.title);
  return shown.join(', ') + (used.length > 2 ? ` 외 ${used.length - 2}개` : '');
}

export function deleteConfirmBody(name: string, stub: boolean, u: PersonUsage | null): string {
  let s = stub
    ? `‘${name}’ 인물 노트(빈 노트)를 휴지통으로 옮깁니다. 회의 노트와 전사는 바뀌지 않습니다.`
    : `‘${name}’ 인물 노트에 직접 쓴 내용이 있습니다. 휴지통으로 옮길까요? Obsidian 휴지통에서 되살릴 수 있습니다.`;
  const k = u ? u.meetings.reduce((n, m) => n + m.mention, 0) : 0;
  if (k > 0) s += ` 요약 ${k}곳에 이 이름이 남아 있습니다(그대로 둡니다).`;
  return s;
}

export function deleteBlockedBody(name: string, u: PersonUsage): string {
  const used = u.meetings.filter((m) => m.speaker > 0 || m.attendee);
  return `‘${name}’은(는) 회의 ${used.length}개에서 화자 또는 참석자로 쓰이고 있습니다: ${titles(u)}. 이름이 틀렸다면 이름을 바꿔 주세요.`;
}

export function renamePreviewLine(item: PersonRenamePreview['items'][number]): string {
  if (item.skip) return item.skip;
  const parts: string[] = [];
  if (item.speaker > 0) parts.push(`화자 발언 ${item.speaker}`);
  if (item.attendee) parts.push('참석자');
  if (item.roleMap > 0) parts.push(`역할 지정 ${item.roleMap}`);
  if (item.mention > 0) parts.push(`요약 ${item.mention}`);
  return parts.join(' · ');
}

export function peopleNoteLine(p: Pick<PersonRenamePreview, 'people' | 'from' | 'to'>): string | null {
  switch (p.people) {
    case 'merge':
      return `인물 노트: 빈 노트 ‘${p.from}’는 지우고 ‘${p.to}’ 노트를 씁니다.`;
    case 'create':
      return `인물 노트: ‘${p.to}’를 새로 만들고 빈 노트 ‘${p.from}’는 지웁니다.`;
    case 'kept-touched':
      return `인물 노트: ‘${p.from}’에 직접 쓴 내용이 있어 그대로 둡니다. Obsidian에서 파일 이름을 바꾸면 링크도 함께 바뀝니다.`;
    case 'kept-case':
      return '인물 노트: 대소문자만 다른 이름이라 파일은 그대로 둡니다.';
    default:
      return null;
  }
}

export function kindChangeLine(p: Pick<PersonRenamePreview, 'kindChanges'>): string | null {
  return p.kindChanges > 0 ? `새 이름에 맞춰 회의 ${p.kindChanges}개의 회의 유형이 자동 규칙에 따라 바뀝니다.` : null;
}

export function renameDoneText(from: string, to: string, r: Pick<PersonRenameResult, 'done' | 'skipped'>): string {
  return `‘${from}’ → ‘${to}’: 회의 ${r.done.length}개를 바꿨습니다.${r.skipped.length > 0 ? ` ${r.skipped.length}개는 건너뛰었습니다.` : ''}`;
}

export function filterPeople<T extends { name: string }>(rows: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q === '' ? rows : rows.filter((r) => r.name.toLowerCase().includes(q));
}
