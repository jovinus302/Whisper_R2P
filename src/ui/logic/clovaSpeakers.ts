/** Korean preview / result text for the Clova speaker import (pure). */
import type { ClovaSpeakerApplyResult, ClovaSpeakerPreview } from '../../app';
import { peopleTrashedText } from './speakers';
import { formatClock } from './transcriptRows';

export const CLOVA_RUNNING_MSG = '이 회의를 처리하는 중이라 지금은 화자를 가져올 수 없습니다. 처리가 끝난 뒤 다시 시도해 주세요.';
export const CLOVA_FLOW_MSG = '이 회의의 분석이 진행 중입니다. 끝난 뒤에 다시 시도해 주세요.';
export const WEAK_LIMIT = 20;

export interface ClovaPreviewView {
  headline: string;
  mapping: string[];
  notes: string[];
  warnings: string[];
  weak: string[];
  canApply: boolean;
}

const UNKNOWN = '(화자 미상)';
const KIND_LABEL: Record<string, string> = { ambiguous: '애매함', none: '겹침 없음', unnamed: '클로바 이름 없음' };

export function clovaPreviewView(p: ClovaSpeakerPreview): ClovaPreviewView {
  const plan = p.plan;
  const changed = plan.changed.length;
  const total = plan.blocks.length;
  const headline =
    changed > 0
      ? `발언 블록 ${total}개 중 ${changed}개의 화자를 바꿉니다.`
      : p.attendeesChange
        ? '발언 블록의 화자는 이미 같습니다. 참석자 목록만 바꿉니다.'
        : '바꿀 것이 없습니다. 이미 클로바 노트와 같습니다.';
  const canApply = changed > 0 || p.attendeesChange;

  const mapping = plan.labels.map((l) => {
    const shown = l.label ?? UNKNOWN;
    if (l.rename !== null) return `‘${shown}’ → ${l.rename} (발언 ${l.blocks}개, 요약·할 일 표기도 함께)`;
    if (l.split.length === 1 && l.split[0].name === l.label) return `‘${shown}’ 그대로 (발언 ${l.blocks}개)`;
    const parts = l.split.map((s) => `${s.name ?? UNKNOWN} ${s.blocks}개`).join(' · ');
    return `‘${shown}’ → 블록별: ${parts}${l.label !== null ? ' (요약 표기는 그대로)' : ''}`;
  });

  const notes: string[] = [];
  if (plan.byText > 0) {
    notes.push(
      plan.byTime > 0
        ? `문장이 맞는 블록 ${plan.byText}개는 문장 위치로, ${plan.byTime}개는 시간으로 화자를 정했습니다.`
        : `문장이 맞는 블록 ${plan.byText}개의 화자를 문장 위치로 정했습니다.`,
    );
  } else if (plan.byTime > 0) {
    notes.push(`문장으로 맞출 수 있는 블록이 없어 ${plan.byTime}개 모두 시간으로 화자를 정했습니다.`);
  }
  for (const l of plan.labels) {
    if (l.dissolved && l.label !== null) {
      notes.push(`‘${l.label}’은(는) 여러 사람으로 나뉘어 요약·할 일의 ‘${l.label}’ 표기는 그대로 둡니다. 필요하면 요약에서 직접 고쳐 주세요.`);
    }
  }
  const n = plan.counts;
  if (n.mixed > 0) notes.push(`여러 사람이 섞인 블록 ${n.mixed}개는 가장 오래 말한 사람으로 정했습니다.`);
  if (n.ambiguous > 0) notes.push(`겹침이 비슷해 애매한 블록 ${n.ambiguous}개는 아래 목록에서 확인해 주세요.`);
  if (n.none > 0) notes.push(`클로바 노트와 시간이 겹치지 않는 블록 ${n.none}개는 그대로 둡니다.`);
  if (n.unnamed > 0) notes.push(`클로바에서도 이름이 없는 화자의 블록 ${n.unnamed}개는 그대로 둡니다.`);
  const o = plan.offsetSec;
  const maxDrift = plan.drift ? Math.max(Math.abs(plan.drift.min), Math.abs(plan.drift.max)) : 0;
  if (plan.drift !== null && maxDrift >= 3) {
    notes.push(`이 회의의 블록 시각이 클로바 노트와 최대 ${maxDrift}초 어긋나 있어 문장 위치로 맞췄습니다.`);
  } else if (o !== 0) notes.push(`클로바 노트 시각이 ${Math.abs(o)}초 ${o > 0 ? '이르게' : '늦게'} 적혀 있어 맞춰서 비교했습니다.`);
  if (p.attendeesChange) {
    notes.push(`참석자: ${p.attendeesBefore.join(', ') || '없음'} → ${p.attendeesAfter.join(', ') || '없음'}`);
  }

  const warnings: string[] = [];
  if (p.dateMismatch) {
    warnings.push(`클로바 노트 날짜(${p.dateMismatch.clova})가 이 회의 날짜(${p.dateMismatch.meeting})와 다릅니다. 같은 회의인지 확인해 주세요.`);
  }
  if (p.reviewed && Object.keys(plan.rename).length > 0) warnings.push('검토 완료된 회의입니다. 정리본의 화자 표기도 바뀝니다.');
  if (plan.mixedRatio > 0.4) {
    warnings.push('이 회의의 화자 구분이 클로바와 많이 달라 여러 사람이 섞인 블록이 많습니다. 적용한 뒤 블록별로 확인해 주세요.');
  }
  if (plan.eligible > 0 && plan.byText / plan.eligible < 0.5 && plan.byTime > 0) {
    warnings.push('문장이 맞지 않아 시간으로 정한 블록이 많습니다. 이 회의는 블록 시각이 클로바 노트와 어긋날 수 있으니 적용한 뒤 블록별로 확인해 주세요.');
  }
  warnings.push(...plan.warnings);

  const weak = p.weak.slice(0, WEAK_LIMIT).map((w) => {
    const kind = KIND_LABEL[w.kind] ?? w.kind;
    const via = w.via === 'time' && w.kind !== 'none' ? ' · 시간 기준' : '';
    return `[${formatClock(w.startSec)}] ${w.from ?? UNKNOWN} → ${w.final ?? UNKNOWN} · ${kind}${via} · ${w.text}`;
  });
  if (p.weak.length > WEAK_LIMIT) weak.push(`외 ${p.weak.length - WEAK_LIMIT}개`);

  return { headline, mapping, notes, warnings, weak, canApply };
}

export function clovaResultNotice(r: ClovaSpeakerApplyResult): string {
  if (r.changed > 0) {
    const renames = Object.keys(r.renamed).length;
    return `클로바 노트의 화자를 가져왔습니다. 블록 ${r.changed}개를 바꿨습니다.${renames > 0 ? ' 요약·프로젝트 노트의 화자 표기도 함께 바꿨습니다.' : ''}${peopleTrashedText(r.peopleTrashed)}`;
  }
  return `참석자 목록을 클로바 노트에 맞췄습니다.${peopleTrashedText(r.peopleTrashed)}`;
}
