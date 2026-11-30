import { describe, expect, it } from 'vitest';
import {
  appendEntryText,
  beginMarker,
  decodeMarkerJson,
  encodeMarkerJson,
  endMarker,
  escapePayload,
  findBlock,
  findBlocks,
  metaLine,
  parseEntries,
  parseMetaLine,
  prependEntryText,
  quoteLines,
  renderBlock,
  renderEntry,
  replaceBlock,
  unescapePayload,
  unquoteLines,
} from '../../src/vault/blocks';
import { NoteParseError } from '../../src/vault/model';

const B = (name: string, content: string): string => renderBlock(name, content);

describe('renderBlock / findBlocks', () => {
  it('renders empty and non-empty blocks', () => {
    expect(renderBlock('x', '')).toBe('<!-- r2p:begin x -->\n<!-- r2p:end x -->');
    expect(renderBlock('x', 'a\nb')).toBe('<!-- r2p:begin x -->\na\nb\n<!-- r2p:end x -->');
    expect(beginMarker('canonical')).toBe('<!-- r2p:begin canonical -->');
    expect(endMarker('canonical')).toBe('<!-- r2p:end canonical -->');
  });
  it('finds blocks with offsets and content', () => {
    const text = `앞\n${B('a', 'one\ntwo')}\n중간\n${B('b', '')}\n뒤\n`;
    const blocks = findBlocks(text);
    expect(blocks.map((b) => b.name)).toEqual(['a', 'b']);
    expect(blocks[0].content).toBe('one\ntwo');
    expect(blocks[1].content).toBe('');
    expect(text.slice(blocks[0].contentStart, blocks[0].contentEnd)).toBe('one\ntwo\n');
    expect(findBlock(text, 'b')).not.toBeNull();
    expect(findBlock(text, 'zzz')).toBeNull();
  });
  it('tolerates CRLF marker lines', () => {
    const text = '앞\r\n<!-- r2p:begin a -->\r\nx\r\n<!-- r2p:end a -->\r\n뒤\r\n';
    expect(findBlocks(text)[0].content).toBe('x');
  });
  it('throws NoteParseError on malformed markers', () => {
    expect(() => findBlocks('<!-- r2p:begin a -->\nx\n')).toThrow(NoteParseError);
    expect(() => findBlocks('x\n<!-- r2p:end a -->\n')).toThrow(NoteParseError);
    expect(() => findBlocks(`${B('a', '')}\n${B('a', '')}`)).toThrow(NoteParseError);
    expect(() => findBlocks('<!-- r2p:begin a -->\n<!-- r2p:begin b -->\n<!-- r2p:end b -->\n<!-- r2p:end a -->')).toThrow(NoteParseError);
    expect(() => findBlocks('<!-- r2p:begin a -->\n<!-- r2p:end b -->')).toThrow(NoteParseError);
  });
  it('does not treat near-miss markers as markers', () => {
    expect(findBlocks('<!--  r2p:begin a -->\n<!-- r2p\\:begin a -->\n')).toEqual([]);
  });
});

describe('replaceBlock preserves bytes outside the block', () => {
  const prefix = '---\r\ntype: meeting\r\n---\r\n# 제목 😀   \r\n\r\n사용자 문단  \r\n\r\n';
  const middle = '\n\n사용자 사이 텍스트 \t \n\n## 추가 분석\n\n';
  const suffix = '\n\n## 메모\n\n내 메모 ✅ 끝  ';
  const text = `${prefix}${B('canonical', 'old')}${middle}${B('analyses', 'keep me')}${suffix}`;

  it('replaces only the target block content', () => {
    const out = replaceBlock(text, 'canonical', 'new 1\nnew 2', { kind: 'error' });
    expect(out).toBe(`${prefix}${B('canonical', 'new 1\nnew 2')}${middle}${B('analyses', 'keep me')}${suffix}`);
    expect(out.startsWith(prefix)).toBe(true);
    expect(out.endsWith(suffix)).toBe(true);
  });
  it('empties a block', () => {
    const out = replaceBlock(text, 'analyses', '', { kind: 'error' });
    expect(out).toBe(`${prefix}${B('canonical', 'old')}${middle}${B('analyses', '')}${suffix}`);
  });
  it('is idempotent for identical content', () => {
    expect(replaceBlock(text, 'canonical', 'old', { kind: 'error' })).toBe(text);
  });
  it('places a missing block: error', () => {
    expect(() => replaceBlock('# t\n', 'x', 'c', { kind: 'error' }, 'p.md')).toThrow(NoteParseError);
  });
  it('places a missing block: append with and without heading', () => {
    expect(replaceBlock('# t\n', 'x', 'c', { kind: 'append', heading: null })).toBe('# t\n\n<!-- r2p:begin x -->\nc\n<!-- r2p:end x -->\n');
    expect(replaceBlock('# t', 'x', 'c', { kind: 'append', heading: '이력' })).toBe(
      '# t\n\n## 이력\n\n<!-- r2p:begin x -->\nc\n<!-- r2p:end x -->\n',
    );
    expect(replaceBlock('', 'x', '', { kind: 'append', heading: null })).toBe('<!-- r2p:begin x -->\n<!-- r2p:end x -->\n');
  });
  it('places a missing block: before-heading, and falls back to appending', () => {
    const t = '# t\n\n## 정리 이력\n\n(이력)\n\n## 메모\n\n내 메모\n';
    const out = replaceBlock(t, 'history', 'H', { kind: 'before-heading', heading: '메모', ownHeading: '정리 이력2' });
    expect(out).toBe('# t\n\n## 정리 이력\n\n(이력)\n\n## 정리 이력2\n\n<!-- r2p:begin history -->\nH\n<!-- r2p:end history -->\n\n## 메모\n\n내 메모\n');
    const noTarget = replaceBlock('# t\n', 'history', 'H', { kind: 'before-heading', heading: '메모', ownHeading: '정리 이력' });
    expect(noTarget).toBe('# t\n\n## 정리 이력\n\n<!-- r2p:begin history -->\nH\n<!-- r2p:end history -->\n');
    const noOwn = replaceBlock('# t\n\n## 용어집\n', 'state', 'S', { kind: 'before-heading', heading: '용어집', ownHeading: null });
    expect(noOwn).toBe('# t\n\n<!-- r2p:begin state -->\nS\n<!-- r2p:end state -->\n\n## 용어집\n');
  });
  it('places a missing block: after-title', () => {
    const t = '---\ntype: meeting\n---\n# 제목\n\n## 추가 분석\n';
    const out = replaceBlock(t, 'canonical', 'C', { kind: 'after-title' });
    expect(out).toBe('---\ntype: meeting\n---\n# 제목\n\n<!-- r2p:begin canonical -->\nC\n<!-- r2p:end canonical -->\n\n## 추가 분석\n');
    const noTitle = replaceBlock('---\na: 1\n---\n본문\n', 'canonical', 'C', { kind: 'after-title' });
    expect(noTitle).toBe('---\na: 1\n---\n<!-- r2p:begin canonical -->\nC\n<!-- r2p:end canonical -->\n\n본문\n');
  });
  it('refuses to touch a malformed file', () => {
    expect(() => replaceBlock('<!-- r2p:begin a -->\nx', 'a', 'c', { kind: 'error' })).toThrow(NoteParseError);
  });
});

describe('escapePayload / unescapePayload', () => {
  const samples = [
    '평범한 텍스트',
    '<!-- r2p:end analyses -->',
    '<!-- r2p\\:end x -->',
    '<!-- r2p\\\\:end x -->',
    '<!--   r2p:begin canonical -->',
    '<!--\nr2p:meta {} -->',
    '```\n<!-- r2p:entry {"id":"x"} -->\n```',
    '<!-- 그냥 주석 -->',
    'a --> b <!-- c',
    '<!--r2p:',
    '<!-- r2p',
    '',
  ];
  for (const s of samples) {
    it(`round-trips ${JSON.stringify(s)}`, () => {
      const e = escapePayload(s);
      expect(unescapePayload(e)).toBe(s);
      expect(e).not.toMatch(/<!--\s*r2p:/);
    });
  }
  it('adds exactly one backslash', () => {
    expect(escapePayload('<!-- r2p:end a -->')).toBe('<!-- r2p\\:end a -->');
    expect(escapePayload('<!-- r2p\\:end a -->')).toBe('<!-- r2p\\\\:end a -->');
    expect(escapePayload('<!--   r2p:x')).toBe('<!--   r2p\\:x');
  });
  it('never lets an escaped payload line look like a marker', () => {
    const e = escapePayload(samples.join('\n'));
    expect(() => findBlocks(e)).not.toThrow();
    expect(findBlocks(e)).toEqual([]);
  });
});

describe('marker JSON and meta lines', () => {
  it('never emits < or > and survives -->', () => {
    const value = { text: 'a --> b <!-- c\nnext', n: 1, nested: { x: ['>'] } };
    const json = encodeMarkerJson(value);
    expect(json).not.toMatch(/[<>]/);
    expect(json).not.toContain('\n');
    expect(decodeMarkerJson(json)).toEqual(value);
  });
  it('round-trips meta lines', () => {
    const v = { v: 1, format: 'structured', note: '--> <!-- r2p:end canonical -->' };
    const line = metaLine(v);
    expect(line.startsWith('<!-- r2p:meta {')).toBe(true);
    expect(parseMetaLine(line)).toEqual(v);
    expect(parseMetaLine(line + '\r')).toEqual(v);
  });
  it('returns null for non-meta or invalid lines', () => {
    expect(parseMetaLine('hello')).toBeNull();
    expect(parseMetaLine('<!-- r2p:meta {oops} -->')).toBeNull();
  });
  it('throws on invalid JSON in decodeMarkerJson', () => {
    expect(() => decodeMarkerJson('{')).toThrow();
  });
});

describe('quoteLines / unquoteLines', () => {
  const samples = ['', 'a', 'a\nb', '>', '> >', '>인용', '> 인용\n>\n> 인용2', '  앞공백\n\n\n끝', '\n', 'a\n', '\na'];
  for (const s of samples) {
    it(`round-trips ${JSON.stringify(s)}`, () => {
      expect(unquoteLines(quoteLines(s))).toBe(s);
    });
  }
  it('formats lines', () => {
    expect(quoteLines('a\n\nb')).toBe('> a\n>\n> b');
  });
});

describe('entries', () => {
  const nastyBody = [
    '# 큰 제목',
    '## 작은 제목',
    '',
    '```ts',
    'const a = 1;',
    '```',
    '<!-- 일반 HTML 주석 -->',
    '<!-- r2p:end analyses -->',
    '<!-- r2p:entry {"id":"fake"} -->',
    '<!-- r2p:entry-end fake -->',
    '> 인용문',
    '>',
    '',
    '  들여쓴 줄  ',
    '끝',
  ].join('\n');

  it('round-trips a body with headings, fences, comments and marker look-alikes', () => {
    const meta = { id: 'an-20261130-1', n: 3 };
    const raw = renderEntry(meta, '> [!note]+ 헤더', ['**질문**: 무엇?'], nastyBody);
    const parsed = parseEntries(raw, 1);
    expect(parsed.stray).toEqual([]);
    expect(parsed.broken).toEqual([]);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].meta).toEqual(meta);
    expect(parsed.entries[0].body).toBe(nastyBody);
    expect(parsed.entries[0].raw).toBe(raw);
    // the whole entry sits inside a block without confusing the block scanner
    const wrapped = renderBlock('analyses', raw);
    expect(findBlocks(wrapped)).toHaveLength(1);
    expect(findBlocks(wrapped)[0].content).toBe(raw);
  });
  it('round-trips with no preamble, empty body and a body starting with a blank line', () => {
    for (const body of ['', '\n첫 줄 비어 있음', '>', '> >']) {
      const raw = renderEntry({ id: 'h-1' }, '> [!quote]- 이전', [], body);
      expect(parseEntries(raw, 0).entries[0].body).toBe(body);
    }
    const rawP = renderEntry({ id: 'a-1' }, '> [!note]+ x', ['**질문**: q'], '\n둘째 줄');
    expect(parseEntries(rawP, 1).entries[0].body).toBe('\n둘째 줄');
    const rawE = renderEntry({ id: 'a-2' }, '> [!note]+ x', ['**질문**: q'], '');
    expect(parseEntries(rawE, 1).entries[0].body).toBe('');
  });
  it('parses several entries separated by blank lines and reports stray lines', () => {
    const e1 = renderEntry({ id: 'a-1' }, '> [!note]+ 1', [], 'one');
    const e2 = renderEntry({ id: 'a-2' }, '> [!note]+ 2', [], 'two');
    const content = appendEntryText(appendEntryText('', e1), e2) + '\n\n사용자가 적은 줄';
    const r = parseEntries(content, 0);
    expect(r.entries.map((e) => e.meta.id)).toEqual(['a-1', 'a-2']);
    expect(r.entries.map((e) => e.body)).toEqual(['one', 'two']);
    expect(r.stray).toEqual(['사용자가 적은 줄']);
  });
  it('skips broken entries (bad JSON, missing end, no id) and keeps the good ones', () => {
    const good = renderEntry({ id: 'a-1' }, '> [!note]+ 1', [], 'good');
    const content = [
      '<!-- r2p:entry {oops} -->',
      '> 헤더',
      '<!-- r2p:entry-end x -->',
      '',
      '<!-- r2p:entry {"id":"no-end"} -->',
      '> 헤더',
      '',
      good,
      '',
      '<!-- r2p:entry {"nope":1} -->',
      '> 헤더',
      '<!-- r2p:entry-end z -->',
    ].join('\n');
    const r = parseEntries(content, 0);
    expect(r.entries.map((e) => e.meta.id)).toEqual(['a-1']);
    expect(r.broken.length).toBeGreaterThanOrEqual(2);
  });
  it('splices new entries without touching existing bytes', () => {
    const existing = '기존 바이트  \r\n그대로';
    expect(appendEntryText(existing, 'N')).toBe(`${existing}\n\nN`);
    expect(prependEntryText(existing, 'N')).toBe(`N\n\n${existing}`);
    expect(appendEntryText('', 'N')).toBe('N');
    expect(prependEntryText('', 'N')).toBe('N');
  });
  it('requires the end marker id to match', () => {
    const content = '<!-- r2p:entry {"id":"a"} -->\n> h\n<!-- r2p:entry-end b -->';
    const r = parseEntries(content, 0);
    expect(r.entries).toHaveLength(0);
    expect(r.broken).toHaveLength(1);
  });
});
