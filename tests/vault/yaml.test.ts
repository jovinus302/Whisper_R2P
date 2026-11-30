import { describe, expect, it } from 'vitest';
import { formatYamlValue, parseFrontmatter, patchFrontmatter, renderFrontmatter } from '../../src/vault/yaml';
import type { YamlValue } from '../../src/vault/yaml';

describe('formatYamlValue', () => {
  const table: Array<[YamlValue, string]> = [
    ['주간회의', '주간회의'],
    ['14:00', '"14:00"'],
    ['[[알파]]', '"[[알파]]"'],
    ['true', '"true"'],
    ['No', '"No"'],
    ['null', '"null"'],
    ['2026-11-30', '2026-11-30'],
    ['007', '"007"'],
    ['gpt-5.4', 'gpt-5.4'],
    ['Voice 001.m4a', 'Voice 001.m4a'],
    ['gemini/gemini-3.5-flash', '"gemini/gemini-3.5-flash"'],
    ['a: b', '"a: b"'],
    ['끝에 공백 ', '"끝에 공백 "'],
    ['따옴표 "x"', '"따옴표 \\"x\\""'],
    ['', '""'],
    ['# 주석', '"# 주석"'],
    [null, 'null'],
    [true, 'true'],
    [74, '74'],
    [1.5, '1.5'],
    [[], '[]'],
    [['[[김하늘]]', '이바다', 'a, b'], '["[[김하늘]]", 이바다, "a, b"]'],
  ];
  for (const [v, expected] of table) {
    it(`formats ${JSON.stringify(v)}`, () => {
      expect(formatYamlValue(v)).toBe(expected);
    });
  }
});

describe('renderFrontmatter / parseFrontmatter round trip', () => {
  const nasty = ['14:00', '[[알파]]', 'true', '007', '"quoted"', 'back\\slash', 'a, b', '한 줄\n두 줄', '- 대시', '2026-11-30', '  앞공백', '#해시', "it's", '', 'null', '~'];
  it('round-trips strings that need quoting', () => {
    for (const s of nasty) {
      const text = renderFrontmatter([['k', s]]);
      expect(parseFrontmatter(text).data.k, JSON.stringify(s)).toBe(s);
    }
  });
  it('round-trips arrays, numbers, booleans and null', () => {
    const entries: Array<[string, YamlValue]> = [
      ['type', 'meeting'],
      ['attendees', ['[[김하늘]]', '[[이바다]]', '화자1']],
      ['empty', []],
      ['n', 74],
      ['f', false],
      ['nothing', null],
    ];
    const text = renderFrontmatter(entries);
    const p = parseFrontmatter(text);
    expect(p.present).toBe(true);
    expect(p.data).toEqual(Object.fromEntries(entries));
    expect(p.body).toBe('');
  });
  it('skips undefined entries and emits LF only', () => {
    const text = renderFrontmatter([['a', 'x'], ['b', undefined], ['c', 1]]);
    expect(text).toBe('---\na: x\nc: 1\n---\n');
  });
});

describe('parseFrontmatter tolerance', () => {
  it('reports absence', () => {
    const p = parseFrontmatter('# 제목\n본문');
    expect(p.present).toBe(false);
    expect(p.body).toBe('# 제목\n본문');
    expect(p.bodyStart).toBe(0);
  });
  it('requires a closing delimiter', () => {
    expect(parseFrontmatter('---\na: 1\n본문').present).toBe(false);
  });
  it('parses user-edited block lists, single quotes, comments and nested maps', () => {
    const text = [
      '---',
      'type: meeting',
      'attendees:',
      '  - "[[김하늘]]"',
      "  - '[[이바다]]'",
      '  - 박구름',
      "title: 'it''s 회의'",
      'status: auto # 자동',
      'nested:',
      '  a: 1',
      '  b: 2',
      'folded: >',
      '  긴 텍스트',
      'count: 3',
      'ratio: 0.5',
      'flag: true',
      'nothing:',
      'tilde: ~',
      'date: 2026-11-30',
      'tags: [meeting, "a, b", \'c\']',
      '---',
      '본문',
    ].join('\n');
    const p = parseFrontmatter(text);
    expect(p.data.attendees).toEqual(['[[김하늘]]', '[[이바다]]', '박구름']);
    expect(p.data.title).toBe("it's 회의");
    expect(p.data.status).toBe('auto');
    expect(p.unsupported).toEqual(['nested', 'folded']);
    expect(p.data.nested).toBeUndefined();
    expect(p.data.count).toBe(3);
    expect(p.data.ratio).toBe(0.5);
    expect(p.data.flag).toBe(true);
    expect(p.data.nothing).toBeNull();
    expect(p.data.tilde).toBeNull();
    expect(p.data.date).toBe('2026-11-30');
    expect(p.data.tags).toEqual(['meeting', 'a, b', 'c']);
    expect(p.body).toBe('본문');
    expect(text.slice(p.bodyStart)).toBe('본문');
  });
  it('tolerates CRLF', () => {
    const p = parseFrontmatter('---\r\ntype: meeting\r\ntitle: "주간회의"\r\n---\r\n본문\r\n');
    expect(p.present).toBe(true);
    expect(p.data.type).toBe('meeting');
    expect(p.data.title).toBe('주간회의');
    expect(p.body).toBe('본문\r\n');
  });
  it('keeps raw inner text when a double-quoted value is not valid JSON', () => {
    const p = parseFrontmatter('---\nk: "bad \\q escape"\n---\n');
    expect(p.data.k).toBe('bad \\q escape');
  });
});

describe('patchFrontmatter', () => {
  const base = [
    '---',
    'type: meeting',
    'custom_key:   spaced   value  ',
    'attendees:',
    '  - "[[김하늘]]"',
    '  - 박구름',
    'nested:',
    '  a: 1',
    'status: auto',
    '---',
    '# 본문 ',
    '',
  ].join('\n');

  it('replaces a block-list value with one line and keeps other bytes', () => {
    const out = patchFrontmatter(base, [['attendees', ['[[이바다]]']]]);
    expect(out).toBe(
      ['---', 'type: meeting', 'custom_key:   spaced   value  ', 'attendees: ["[[이바다]]"]', 'nested:', '  a: 1', 'status: auto', '---', '# 본문 ', ''].join('\n'),
    );
  });
  it('keeps unknown keys, unsupported keys and the body untouched when updating another key', () => {
    const out = patchFrontmatter(base, [['status', 'reviewed']]);
    expect(out).toBe(base.replace('status: auto', 'status: reviewed'));
  });
  it('inserts missing keys before the closing delimiter', () => {
    const out = patchFrontmatter(base, [['summary_model', 'gpt-5.4'], ['pipeline_version', 1]]);
    expect(out).toBe(base.replace('status: auto\n---', 'status: auto\nsummary_model: gpt-5.4\npipeline_version: 1\n---'));
  });
  it('ignores undefined updates', () => {
    expect(patchFrontmatter(base, [['x', undefined]])).toBe(base);
  });
  it('prepends a frontmatter block when absent', () => {
    expect(patchFrontmatter('# 제목\n', [['a', 'b']])).toBe('---\na: b\n---\n# 제목\n');
    expect(patchFrontmatter('# 제목\n', [])).toBe('# 제목\n');
  });
  it('works on CRLF files and keeps their line endings', () => {
    const crlf = '---\r\ntype: meeting\r\nstatus: auto\r\n---\r\n# 제목\r\n';
    const out = patchFrontmatter(crlf, [['status', 'reviewed'], ['summary_model', 'gpt-5.4']]);
    expect(out).toBe('---\r\ntype: meeting\r\nstatus: reviewed\r\nsummary_model: gpt-5.4\r\n---\r\n# 제목\r\n');
  });
  it('does not confuse key prefixes', () => {
    const t = '---\nstatus_note: x\nstatus: auto\n---\n';
    expect(patchFrontmatter(t, [['status', 'reviewed']])).toBe('---\nstatus_note: x\nstatus: reviewed\n---\n');
  });
});
