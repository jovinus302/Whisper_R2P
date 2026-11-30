import { Menu, Notice } from 'obsidian';
import { assignSpeakers } from '../../app';
import type { MeetingDetail } from '../../app/meetingReadModel';
import { confirmModal, promptText } from '../ConfirmModal';
import { isUnnamedLabel, renameConfirmBody, speakerCandidates } from '../logic/speakers';
import { formatClock } from '../logic/transcriptRows';
import { noticeError } from '../util';
import type { ScreenContext } from './types';

const MENU_MAX = 10;

function cut(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n).trimEnd()}…` : s;
}

/** Rename one speaker label (or a wrong name) through `assignSpeakers`; surfaces its warnings. */
export function openSpeakerMenu(
  ctx: ScreenContext,
  evt: MouseEvent,
  o: { meetingPath: string; label: string; detail: MeetingDetail; onStart?: () => void; onDone: () => void },
): void {
  const { label, detail } = o;
  const app = ctx.host.app;
  const current = detail.speakers.map((s) => s.label);
  const candidates = speakerCandidates(detail.doc.frontmatter.attendees, detail.people, { exclude: [label], max: 40 });
  const info = detail.speakers.find((s) => s.label === label);
  const sample = info?.samples[0] ?? null;

  const apply = async (name: string): Promise<void> => {
    const n = name.trim();
    if (n === '' || n === label) return;
    const sampleLine = sample ? `\n\n발언 예: [${formatClock(sample.startSec)}] ${cut(sample.text, 80)}` : '';
    const ok = await confirmModal(app, {
      title: '화자 이름 바꾸기',
      body: renameConfirmBody(label, n, current) + sampleLine,
      ok: '바꾸기',
      cancel: '취소',
    });
    if (!ok) return;
    o.onStart?.();
    try {
      const r = await assignSpeakers(ctx.host.buildDeps(), o.meetingPath, { [label]: n });
      const base = Object.keys(r.renamed).length === 0 ? '바꿀 이름이 없습니다.' : `화자 이름을 바꿨습니다. ‘${label}’ → ‘${n}’`;
      new Notice(r.warnings.length > 0 ? `${base} ${r.warnings.join(' ')}` : base, r.warnings.length > 0 ? 10000 : undefined);
    } catch (e) {
      noticeError('이름을 바꾸지 못했습니다', e);
    }
    o.onDone();
  };

  const m = new Menu();
  m.addItem((i) => i.setTitle(`‘${label}’ ${isUnnamedLabel(label) ? '이름 지정' : '이름 바꾸기'}`).setDisabled(true));
  if (sample) m.addItem((i) => i.setTitle(`[${formatClock(sample.startSec)}] ${cut(sample.text, 48)}`).setDisabled(true));
  for (const name of candidates.slice(0, MENU_MAX)) {
    const merge = current.includes(name);
    m.addItem((i) =>
      i
        .setTitle(merge ? `${name} (이 회의의 다른 화자와 합치기)` : name)
        .setIcon(merge ? 'merge' : 'user')
        .onClick(() => void apply(name)),
    );
  }
  m.addItem((i) =>
    i.setTitle('직접 입력…').setIcon('pencil').onClick(() => {
      void promptText(app, {
        title: `‘${label}’ 이름`,
        placeholder: '예: 김하늘',
        ok: '다음',
        suggestions: candidates,
      }).then((v) => (v ? apply(v) : undefined));
    }),
  );
  m.addItem((i) => i.setTitle('모든 화자 이름 지정…').setIcon('users').onClick(() => ctx.host.actions.nameSpeakers(o.meetingPath)));
  m.showAtMouseEvent(evt);
}
