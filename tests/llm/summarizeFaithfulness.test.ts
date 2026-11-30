import { describe, expect, it } from 'vitest';
import { buildSummarizeSystem, buildSummarizeUser, SUMMARY_SCHEMA } from '../../src/llm/prompts/summarize';
import { buildContextUpdateSystem } from '../../src/llm/prompts/contextUpdate';
import type { SummarizeInput } from '../../src/llm/summarize';
import { makeMeta, makeSelected, makeTranscript } from './fixtures';

function input(over: Partial<SummarizeInput> = {}): SummarizeInput {
  return { transcript: makeTranscript(), meta: makeMeta(), context: makeSelected(), model: 'm', outputLanguage: 'ko', ...over };
}

describe('summarize prompt: terms are kept as heard and flagged', () => {
  const s = buildSummarizeSystem('ko');

  it('keeps heard terms by default and names the only licences to change one', () => {
    expect(s).toContain('Terms: keep what was heard, flag what is doubtful, never guess');
    expect(s).toContain('<glossary_terms>');
    expect(s).toContain('attendee names');
    expect(s).toContain('Nothing else is a basis');
  });

  it('flags doubtful terms visibly instead of replacing them', () => {
    expect(s).toContain('(표기 불확실)');
    expect(s).toContain('KEEP it as heard');
    expect(s).toContain('Never list such a term in "corrections"');
  });

  it('forbids unsupported dates, numbers and owners', () => {
    expect(s).toContain('Nothing unsupported');
    expect(s).toContain('Do not compute, round, convert or estimate numbers or dates');
    expect(s).toContain('owner\n   and due are null');
  });

  it('keeps the example from an unrelated domain and leaves no placeholder', () => {
    expect(s).not.toContain('{LANGUAGE}');
    expect(s).toContain('school cafeteria');
  });

  it('schema describes corrections as glossary/attendee-licensed only', () => {
    const props = (SUMMARY_SCHEMA.properties as Record<string, { items: { properties: Record<string, { description?: string }> } }>).corrections.items.properties;
    expect(props.basis.description).toMatch(/glossary/);
    expect(props.heard.description).toMatch(/exactly/);
  });
});

describe('summarize user message: glossary terms', () => {
  it('renders supplied glossary terms and an empty marker when there are none', () => {
    const u = buildSummarizeUser(input({ glossary: ['AlphaDB', '베타팀'] }));
    expect(u).toContain('<glossary_terms>\nAlphaDB\n베타팀\n</glossary_terms>');
    expect(buildSummarizeUser(input())).toContain('<glossary_terms>\n(없음)\n</glossary_terms>');
    expect(buildSummarizeUser(input({ glossary: [' ', ''] }))).toContain('<glossary_terms>\n(없음)\n</glossary_terms>');
  });
});

describe('context update prompt', () => {
  it('carries the faithfulness rules', () => {
    const s = buildContextUpdateSystem('ko');
    expect(s).toContain('exactly as it appears in <meeting>');
    expect(s).toContain('(표기 불확실)');
    expect(s).toContain('Do not add any\ndate, deadline, number, owner or fact');
  });
});
