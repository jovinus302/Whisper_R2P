import { normalizeForCompare } from '../vault/markdown';

export const MAX_TITLE_CHARS = 30;

const GENERIC_RAW = [
  '회의', '미팅', '회의록', '정기회의', '주간회의', '월간회의', '팀회의', '미팅노트', '녹음', '메모', '기타', '일반', '논의',
  'meeting', 'untitled', '제목없음', '미분류', 'unsorted',
];

/** Titles too empty to be useful (normalised with normalizeForCompare). */
export const GENERIC_TITLES: ReadonlySet<string> = new Set(GENERIC_RAW.map((t) => normalizeForCompare(t)));

const WRAPPERS: [string, string][] = [
  ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['[', ']'], ['(', ')'], ['<', '>'],
];

const DATE_RES: RegExp[] = [
  /\d{4}\s*[-./년]\s*\d{1,2}\s*[-./월]\s*\d{1,2}\s*일?/g,
  /\d{1,2}\s*월\s*\d{1,2}\s*일/g,
  /\b\d{1,2}[/.]\d{1,2}\b/g,
  /(?:오전|오후)?\s*\d{1,2}\s*시(?![가-힣])(?:\s*\d{1,2}\s*분(?![가-힣]))?/g,
  /\d{1,2}:\d{2}/g,
  /\(?[월화수목금토일]요일\)?/g,
];

// eslint-disable-next-line no-control-regex
const HOSTILE_RE = /[\/:*?"<>|#^[\]\u0000-\u001f]/g;

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function stripWrappers(s: string): string {
  let t = s.trim();
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(/^(?:제목|title)\s*[:：]\s*/i, '').trim();
    for (const [o, c] of WRAPPERS) {
      if (t.length >= 2 && t.startsWith(o) && t.endsWith(c)) t = t.slice(o.length, t.length - c.length).trim();
    }
    if (t === before) break;
  }
  return t;
}

/** Cleans a model-proposed title; null when unusable (the placeholder title then stays). */
export function cleanMeetingTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let t = collapse(raw.normalize('NFC'));
  t = stripWrappers(t);
  for (const re of DATE_RES) t = t.replace(re, ' ');
  t = collapse(t);
  t = t.replace(HOSTILE_RE, ' ');
  t = collapse(t).replace(/^[\s.\-·,]+|[\s.\-·,]+$/g, '');
  const cps = Array.from(t);
  if (cps.length > MAX_TITLE_CHARS) {
    let cut = cps.slice(0, MAX_TITLE_CHARS);
    const insideWord = cps[MAX_TITLE_CHARS] !== ' ' && cut[cut.length - 1] !== ' ';
    if (insideWord) {
      const lastSpace = cut.lastIndexOf(' ');
      if (lastSpace >= 0 && MAX_TITLE_CHARS - lastSpace <= 10) cut = cut.slice(0, lastSpace);
    }
    t = cut.join('').replace(/^[\s.\-·,]+|[\s.\-·,]+$/g, '');
  }
  const letters = t.match(/[\p{L}\p{N}]/gu);
  // digits alone ("123") are no title: at least one letter is needed
  if (!letters || letters.length < 2 || !/\p{L}/u.test(t)) return null;
  if (GENERIC_TITLES.has(normalizeForCompare(t))) return null;
  return t;
}
