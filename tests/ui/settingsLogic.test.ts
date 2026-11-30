import { describe, expect, it } from 'vitest';
import { CUSTOM, bytesToMb, connectionOk, mbToBytes, modelOptions, parseNumberField, setupSteps } from '../../src/ui/logic/settingsLogic';

describe('modelOptions', () => {
  it('is empty without a list', () => {
    expect(modelOptions(null, 'a', 'a')).toEqual([]);
    expect(modelOptions([], 'a', 'a')).toEqual([]);
  });
  it('sorts, dedupes, marks the default, adds the custom entry last', () => {
    const o = modelOptions(['b', 'a', 'b'], 'a', 'b');
    expect(o.map((x) => x.value)).toEqual(['a', 'b', CUSTOM]);
    expect(o[1].label).toBe('b (기본)');
  });
  it('keeps a current value that is not in the list, marked', () => {
    const o = modelOptions(['a'], 'zzz', 'a');
    expect(o[0]).toEqual({ value: 'zzz', label: 'zzz (목록에 없음)' });
  });
});

describe('parseNumberField', () => {
  const r = { min: 5, max: 1800, integer: true, unit: '초' };
  it('accepts valid numbers', () => {
    expect(parseNumberField(' 900 ', r)).toEqual({ ok: true, value: 900 });
    expect(parseNumberField('1,200', r)).toEqual({ ok: true, value: 1200 });
  });
  it('explains every failure', () => {
    expect(parseNumberField('', r)).toEqual({ ok: false, error: '숫자를 입력해 주세요.' });
    expect(parseNumberField('abc', r)).toEqual({ ok: false, error: '숫자를 입력해 주세요.' });
    expect(parseNumberField('4', r)).toEqual({ ok: false, error: '5초 이상이어야 합니다.' });
    expect(parseNumberField('1801', r)).toEqual({ ok: false, error: '1800초 이하여야 합니다.' });
    expect(parseNumberField('10.5', r)).toEqual({ ok: false, error: '정수로 입력해 주세요.' });
  });
  it('allows decimals for MB', () => {
    expect(parseNumberField('12.5', { min: 1, max: 24 })).toEqual({ ok: true, value: 12.5 });
  });
});

describe('MB conversion', () => {
  it('shows MB and stores bytes', () => {
    expect(bytesToMb(20_000_000)).toBe(20);
    expect(bytesToMb(15_500_000)).toBe(15.5);
    expect(mbToBytes(12.5)).toBe(12_500_000);
    expect(mbToBytes(bytesToMb(20_000_000))).toBe(20_000_000);
  });
});

describe('setupSteps / connectionOk', () => {
  const empty = { transcribe: { baseUrl: '', apiKey: '' }, llm: { baseUrl: '', apiKey: '' } };
  const full = { transcribe: { baseUrl: 'u', apiKey: 'k' }, llm: { baseUrl: 'u', apiKey: 'k' } };
  it('tracks progress', () => {
    expect(setupSteps(empty, false).map((s) => s.done)).toEqual([false, false, false]);
    expect(setupSteps(full, false).map((s) => s.done)).toEqual([true, false, false]);
    expect(setupSteps(full, true).map((s) => s.done)).toEqual([true, true, false]);
    expect(setupSteps(empty, true)[1].done).toBe(false);
  });
  it('words the result', () => {
    expect(connectionOk(12)).toContain('12개');
  });
});
