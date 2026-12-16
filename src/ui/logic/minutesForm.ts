/** Pure helpers that read a title and a date out of imported minutes text (the form is prefilled from them). */

function stripTitle(s: string): string {
  const t = s
    .replace(/^[\s>*#-]+/, '')
    .replace(/\*\*/g, '')
    .replace(/^(?:제목|회의명)\s*[:：]\s*/, '')
    .replace(/\s*(?:회의록|회의 내용|회의 결과)\s*$/, '')
    .trim();
  return t;
}

function nonEmptyLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim() !== '');
}

/** Document title: first `#`/`##` heading (the sender's chatter before it is skipped), else a `제목:`/`회의명:` line. */
export function detectMinutesTitle(text: string): string | null {
  const lines = nonEmptyLines(text);
  const head = lines.slice(0, 10).findIndex((l) => /^\s*#{1,6}\s+\S/.test(l));
  const scan = head >= 0 ? lines.slice(head) : lines;
  const h = scan.find((l) => /^\s*#{1,2}\s+\S/.test(l));
  if (h && head >= 0) {
    const t = stripTitle(h);
    if (t !== '') return t;
  }
  for (const l of lines.slice(0, 30)) {
    const m = /^[\s>*-]*(?:\*\*)?(?:제목|회의명)(?:\*\*)?\s*[:：]\s*(.+)$/.exec(l);
    if (m) {
      const t = stripTitle(m[1]);
      if (t !== '') return t;
    }
  }
  return null;
}

/** Title for a verbatim import with no detected title: first non-chatter non-empty line (<= 40 chars), else a fixed name. */
export function minutesFallbackTitle(text: string): string {
  const d = detectMinutesTitle(text);
  if (d !== null) return d;
  const lines = nonEmptyLines(text);
  const first = lines.find((l) => stripTitle(l) !== '');
  if (first) {
    const t = stripTitle(first);
    return t.length > 40 ? t.slice(0, 40).trim() : t;
  }
  return '가져온 회의록';
}

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function timeOf(line: string): string | null {
  const a = /(\d{1,2}):(\d{2})/.exec(line);
  if (a) {
    const h = Number(a[1]);
    const m = Number(a[2]);
    if (h < 24 && m < 60) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const b = /(오전|오후)\s*(\d{1,2})시(?:\s*(\d{1,2})분)?/.exec(line);
  if (b) {
    let h = Number(b[2]);
    const m = b[3] ? Number(b[3]) : 0;
    if (h >= 1 && h <= 12 && m < 60) {
      if (b[1] === '오후' && h !== 12) h += 12;
      if (b[1] === '오전' && h === 12) h = 0;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
  }
  return null;
}

function dateOfLine(line: string, labelled: boolean, now: Date): string | null {
  const a = /(\d{4})[-./]\s?(\d{1,2})[-./]\s?(\d{1,2})\.?/.exec(line);
  if (a) {
    const r = validDate(Number(a[1]), Number(a[2]), Number(a[3]));
    if (r) return r;
  }
  const b = /(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/.exec(line);
  if (b) {
    const r = validDate(Number(b[1]), Number(b[2]), Number(b[3]));
    if (r) return r;
  }
  if (labelled) {
    const c = /(\d{1,2})월\s*(\d{1,2})일/.exec(line);
    if (c) return validDate(now.getFullYear(), Number(c[1]), Number(c[2]));
  }
  return null;
}

/** Meeting date (and time when written on the same line) from the first lines of the minutes; null when none. */
export function detectMinutesDate(text: string, now: Date): { date: string; time: string | null } | null {
  const lines = nonEmptyLines(text).slice(0, 30);
  const label = /일시|날짜|일자|회의\s*일|date/i;
  const labelled = lines.filter((l) => label.test(l));
  for (const l of labelled) {
    const date = dateOfLine(l, true, now);
    if (date) return { date, time: timeOf(l) };
  }
  for (const l of lines.slice(0, 5)) {
    const date = dateOfLine(l, false, now);
    if (date) return { date, time: timeOf(l) };
  }
  return null;
}

/** Label of the re-summarize action: minutes notes say what it does ("구조화하기" for an unstructured verbatim import). */
export function redoLabel(doc: { frontmatter: { sourceKind?: 'minutes' }; canonical: { origin: { kind: string; mode?: string } } | null }): string {
  if (doc.frontmatter.sourceKind !== 'minutes') return '요약 다시 만들기';
  const o = doc.canonical?.origin;
  return o && o.kind === 'pipeline' && o.mode === 'verbatim' ? '구조화하기' : '회의록 다시 정리';
}

/** Parses "PM=한새봄, CTO=서지호" (commas or line breaks; `=` or `:`) into a role -> name map. */
export function parseRoleMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(/[,\n;]/)) {
    const m = /^\s*([^=:：]+?)\s*[=:：]\s*(.+?)\s*$/.exec(part);
    if (m && m[1] !== '' && m[2] !== '') out[m[1]] = m[2];
  }
  return out;
}
