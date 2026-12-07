import { describe, expect, it } from 'vitest';
import { decideMeetingKind } from '../../src/kinds/decide';
import { DEFAULT_KINDS } from '../../src/kinds/model';
import type { KindDecision } from '../../src/vault/model';

const none: KindDecision = { kind: null, method: 'none', confidence: null, reason: 'x', matchedBy: null };
const rule = (kind: string): KindDecision => ({ kind, method: 'rule', confidence: 'high', reason: 'r', matchedBy: 'a' });
const base = { kinds: DEFAULT_KINDS, existing: null, requested: null, rule: none, llm: null };

describe('decideMeetingKind', () => {
  it('keeps a manual kind', () => {
    const r = decideMeetingKind({ ...base, existing: { kind: '내부회의', auto: false }, rule: rule('팀장 리뷰') });
    expect(r.write).toBeNull();
    expect(r.decision.method).toBe('kept');
  });
  it('replaces an automatic kind with the rule result', () => {
    const r = decideMeetingKind({ ...base, existing: { kind: '내부회의', auto: true }, rule: rule('팀장 리뷰') });
    expect(r.write).toEqual({ name: '팀장 리뷰', auto: true });
  });
  it('a requested kind is manual', () => {
    const r = decideMeetingKind({ ...base, requested: '파트장 리뷰', rule: rule('팀장 리뷰') });
    expect(r.write).toEqual({ name: '파트장 리뷰', auto: false });
    expect(r.decision.method).toBe('manual');
  });
  it('uses a confident model guess from the list', () => {
    const r = decideMeetingKind({ ...base, llm: { kind: '팀장 리뷰', confidence: 'medium' } });
    expect(r.write).toEqual({ name: '팀장 리뷰', auto: true });
    expect(r.decision.method).toBe('llm');
  });
  it('drops a low-confidence or unknown guess', () => {
    expect(decideMeetingKind({ ...base, llm: { kind: '팀장 리뷰', confidence: 'low' } }).write).toBeNull();
    expect(decideMeetingKind({ ...base, llm: { kind: '없는 유형', confidence: 'high' } }).write).toBeNull();
  });
  it('undecided keeps an existing automatic kind', () => {
    const r = decideMeetingKind({ ...base, existing: { kind: '내부회의', auto: true } });
    expect(r.write).toBeNull();
    expect(r.decision.kind).toBe('내부회의');
    expect(r.decision.method).toBe('none');
  });
});
