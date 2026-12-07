import { describe, expect, it } from 'vitest';
import { DEFAULT_KINDS, KINDS_TEMPLATE, kindByModelName, kindPromptLine, kindByName, parseKinds, renderKindLine } from '../../src/kinds/model';

describe('parseKinds', () => {
  it('missing note gives the defaults', () => {
    const p = parseKinds(null);
    expect(p.fromNote).toBe(false);
    expect(p.kinds.map((k) => k.name)).toEqual(DEFAULT_KINDS.map((k) => k.name));
  });

  it('the template parses to the defaults', () => {
    const p = parseKinds(KINDS_TEMPLATE);
    expect(p.fromNote).toBe(true);
    expect(p.kinds.map((k) => k.name)).toEqual(['팀장 리뷰', '그룹장 리뷰', '파트장 리뷰', '내부회의']);
    expect(p.kinds[1].keywords).toEqual(['그룹장', '상무', '마스터']);
    expect(p.kinds[3].fallback).toBe(true);
    expect(p.kinds.filter((k) => k.fallback)).toHaveLength(1);
  });

  it('an existing heading without lines turns the feature off', () => {
    expect(parseKinds('# x\n\n## 유형\n\n').kinds).toEqual([]);
  });

  it('a note without the heading falls back to the defaults', () => {
    expect(parseKinds('# x\n').kinds.length).toBe(DEFAULT_KINDS.length);
  });

  it('reads an added keyword, notes and me aliases', () => {
    const p = parseKinds('---\nme: [홍길순]\n---\n## 유형\n\n- 팀장 리뷰 ← 팀장, 이나래 — 메모\n- 내부회의 (기본)\n');
    expect(p.me).toEqual(['홍길순']);
    expect(p.kinds[0].keywords).toEqual(['팀장', '이나래']);
    expect(p.kinds[0].note).toBe('메모');
  });

  it('ignores duplicate names and the 미지정 name', () => {
    const p = parseKinds('## 유형\n\n- 가 ← 가\n- 가 ← 나\n- 미지정 ← 다\n');
    expect(p.kinds.map((k) => k.name)).toEqual(['가']);
  });

  it('renders a line that parses back', () => {
    const line = renderKindLine({ name: '팀장 리뷰', keywords: ['팀장', '김가람'], fallback: false, note: null });
    const p = parseKinds(`## 유형\n\n${line}\n`);
    expect(p.kinds[0].keywords).toEqual(['팀장', '김가람']);
  });
});

describe('kindByModelName', () => {
  it('accepts a copied list line, a numbered line and a listed keyword tail, but only for the model path', () => {
    expect(kindByModelName(DEFAULT_KINDS, '내부회의 (기본)')?.name).toBe('내부회의');
    expect(kindByModelName(DEFAULT_KINDS, '1. 팀장 리뷰: 팀장')?.name).toBe('팀장 리뷰');
    expect(kindByModelName(DEFAULT_KINDS, '팀장 리뷰')?.name).toBe('팀장 리뷰');
    expect(kindByModelName(DEFAULT_KINDS, '없는 유형 (기본)')).toBeNull();
    expect(kindByName(DEFAULT_KINDS, '내부회의 (기본)')).toBeNull();
  });
});

describe('title keywords (제목:)', () => {
  const note = '## 유형\n\n- 설계 점검 ← 제목: 설계 점검, 제목：디자인 리뷰, 팀장\n- 내부회의 (기본)\n';
  it('parses 제목: keywords apart from person titles and renders them back', () => {
    const k = parseKinds(note).kinds[0];
    expect(k.titleKeywords).toEqual(['설계 점검', '디자인 리뷰']);
    expect(k.keywords).toEqual(['팀장']);
    expect(renderKindLine(k)).toBe('- 설계 점검 ← 제목: 설계 점검, 제목: 디자인 리뷰, 팀장');
    expect(parseKinds(`## 유형\n\n${renderKindLine(k)}\n`).kinds[0]).toMatchObject({ titleKeywords: k.titleKeywords, keywords: k.keywords });
  });
  it('a kind without 제목: keywords has no titleKeywords', () => {
    expect(parseKinds(note).kinds[1].titleKeywords).toBeUndefined();
  });
  it('an empty 제목: keyword is ignored', () => {
    expect(parseKinds('## 유형\n\n- 가 ← 제목:, 팀장\n').kinds[0]).toMatchObject({ keywords: ['팀장'] });
  });
  it('the model sees title keywords as 제목/내용에 … 가 나오면', () => {
    expect(kindPromptLine(parseKinds(note).kinds[0], 0)).toBe('1. 설계 점검: 팀장; 제목/내용에 ‘설계 점검’, ‘디자인 리뷰’ 가 나오면');
  });
});
