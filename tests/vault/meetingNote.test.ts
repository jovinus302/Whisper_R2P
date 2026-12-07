import { describe, expect, it } from 'vitest';
import { findBlocks } from '../../src/vault/blocks';
import {
  originLabel,
  parseCanonicalBlockContent,
  parseMeetingNote,
  renderAnalysisEntry,
  renderCanonicalBlockContent,
  renderHistoryEntry,
  renderNewMeetingNote,
} from '../../src/vault/meetingNote';
import type { AnalysisEntry, CanonicalRecord, HistoryEntry } from '../../src/vault/model';
import { NoteParseError } from '../../src/vault/model';
import { normalizeSummary, renderCanonicalBody } from '../../src/vault/summaryMarkdown';
import { META, MEETING_NAME, makeSummary } from './fixtures';

function structuredRecord(): CanonicalRecord {
  const summary = normalizeSummary(makeSummary());
  const withIds = {
    ...summary,
    actionItems: summary.actionItems.map((a, i) => ({ ...a, id: `a-20261130-1400-${i + 1}` })),
    attendeesDetected: [],
    newPeople: [],
    newProject: null,
  };
  return {
    origin: { kind: 'pipeline', model: 'gpt-5.4', at: '2026-11-30T16:30:00' },
    format: 'structured',
    markdown: renderCanonicalBody(withIds),
    summary: withIds,
  };
}

function newNote(canonical: CanonicalRecord = structuredRecord(), over: Partial<Parameters<typeof renderNewMeetingNote>[0]> = {}): string {
  return renderNewMeetingNote({
    name: MEETING_NAME,
    meta: META,
    project: '알파',
    attendees: ['김하늘', '이바다'],
    attendeesInferred: false,
    transcriptName: `${MEETING_NAME} (transcript)`,
    transcription: 'gateway:gemini/gemini-3.5-flash',
    summaryModel: 'gpt-5.4',
    canonical,
    ...over,
  });
}

describe('renderNewMeetingNote layout', () => {
  it('matches the documented layout', () => {
    const placeholder: CanonicalRecord = {
      origin: { kind: 'placeholder', reason: '시간 초과', at: '2026-11-30T16:30:00' },
      format: 'markdown',
      markdown: '요약을 생성하지 못했습니다: 시간 초과\n\n전사 노트를 확인하거나 다시 정리를 실행하세요.',
      summary: null,
    };
    const text = newNote(placeholder);
    const metaJson = '{"v":1,"format":"markdown","origin":{"kind":"placeholder","reason":"시간 초과","at":"2026-11-30T16:30:00"}}';
    expect(text).toBe(
      [
        '---',
        'type: meeting',
        'date: 2026-11-30',
        'start: "14:00"',
        'duration_min: 74',
        'title: 주간회의',
        'project: "[[알파]]"',
        'attendees: ["[[김하늘]]", "[[이바다]]"]',
        'attendees_inferred: false',
        'tags: [meeting]',
        'transcript: "[[2026-11-30 1400 주간회의 (transcript)]]"',
        'source_file: Voice 001.m4a',
        'fingerprint: fp-0001',
        'transcription: "gateway:gemini/gemini-3.5-flash"',
        'summary_model: gpt-5.4',
        'status: auto',
        'pipeline_version: 1',
        '---',
        '# 주간회의',
        '',
        '<!-- r2p:begin canonical -->',
        `<!-- r2p:meta ${metaJson} -->`,
        '> [!warning] 요약 생성 실패 · 2026-11-30 16:30',
        '',
        '요약을 생성하지 못했습니다: 시간 초과',
        '',
        '전사 노트를 확인하거나 다시 정리를 실행하세요.',
        '<!-- r2p:end canonical -->',
        '',
        '## 추가 분석',
        '',
        '<!-- r2p:begin analyses -->',
        '<!-- r2p:end analyses -->',
        '',
        '## 정리 이력',
        '',
        '<!-- r2p:begin history -->',
        '<!-- r2p:end history -->',
        '',
        '## 메모',
        '',
        '',
      ].join('\n'),
    );
  });
  it('omits optional keys, keeps required ones, and leaves Unsorted plain', () => {
    const text = newNote(structuredRecord(), {
      meta: { title: '제목', date: '2026-11-30', attendees: [] },
      project: 'Unsorted',
      attendees: ['화자1', '김철수'],
      attendeesInferred: true,
      transcriptName: null,
    });
    expect(text).toContain('project: Unsorted\n');
    expect(text).toContain('attendees: [화자1, "[[김철수]]"]\n');
    expect(text).toContain('attendees_inferred: true\n');
    for (const key of ['start:', 'duration_min:', 'transcript:', 'source_file:', 'fingerprint:']) expect(text).not.toContain(`\n${key}`);
    expect(text).toContain('\ntype: meeting\n');
    expect(text).toContain('\nstatus: auto\n');
  });
  it('is parseable, with well-formed blocks', () => {
    const text = newNote();
    expect(findBlocks(text).map((b) => b.name)).toEqual(['canonical', 'analyses', 'history']);
  });
});

describe('parseMeetingNote', () => {
  it('parses frontmatter, canonical and empty entry blocks', () => {
    const record = structuredRecord();
    const doc = parseMeetingNote(`R2P/Meetings/2026/11/${MEETING_NAME}.md`, newNote(record));
    expect(doc.name).toBe(MEETING_NAME);
    expect(doc.frontmatter).toEqual({
      date: '2026-11-30',
      start: '14:00',
      durationMin: 74,
      title: '주간회의',
      project: '알파',
      attendees: ['김하늘', '이바다'],
      titleAuto: false,
      projectAuto: false,
      meetingKind: null,
      meetingKindAuto: false,
      movingFrom: null,
      attendeesInferred: false,
      termFixes: [],
      transcript: `${MEETING_NAME} (transcript)`,
      sourceFile: 'Voice 001.m4a',
      fingerprint: 'fp-0001',
      transcription: 'gateway:gemini/gemini-3.5-flash',
      summaryModel: 'gpt-5.4',
      status: 'auto',
      pipelineVersion: 1,
    });
    expect(doc.canonical).toEqual(record);
    expect(doc.analyses).toEqual([]);
    expect(doc.history).toEqual([]);
    expect(doc.warnings).toEqual([]);
    expect(doc.transcriptPath).toBe(`R2P/Transcripts/2026/11/${MEETING_NAME} (transcript).md`);
  });
  it('derives the transcript path without a root', () => {
    const doc = parseMeetingNote(`Meetings/2026/11/${MEETING_NAME}.md`, newNote());
    expect(doc.transcriptPath).toBe(`Transcripts/2026/11/${MEETING_NAME} (transcript).md`);
  });
  it('rejects notes that are not meeting notes or have broken markers', () => {
    expect(() => parseMeetingNote('a.md', '# 그냥 노트')).toThrow(NoteParseError);
    expect(() => parseMeetingNote('a.md', '---\ntype: project-context\n---\n')).toThrow(NoteParseError);
    expect(() => parseMeetingNote('a.md', newNote().replace('<!-- r2p:end history -->', ''))).toThrow(NoteParseError);
  });
  it('warns on an unparseable canonical block instead of throwing', () => {
    const text = newNote().replace(/<!-- r2p:meta [^\n]*-->/, '<!-- r2p:meta {broken} -->');
    const doc = parseMeetingNote('R2P/Meetings/2026/11/x.md', text);
    expect(doc.canonical).toBeNull();
    expect(doc.warnings.length).toBe(1);
  });
});

describe('canonical block codec', () => {
  const records: CanonicalRecord[] = [
    structuredRecord(),
    {
      origin: { kind: 'promoted', analysisId: 'an-20261201-1', from: { kind: 'pasted', source: 'chatgpt', label: null }, model: null, at: '2026-12-01T09:00:00' },
      format: 'markdown',
      markdown: '# 큰 제목\n\n## 작은 제목\n```\n<!-- r2p:end canonical -->\n```\n<!-- r2p\\:end x -->\n끝',
      summary: null,
    },
    { origin: { kind: 'placeholder', reason: 'x', at: '2026-12-01T09:00:00' }, format: 'markdown', markdown: '실패', summary: null },
    { origin: { kind: 'pipeline', model: 'm', at: '2026-12-01T09:00:00' }, format: 'markdown', markdown: '', summary: null },
  ];
  records.forEach((r, i) => {
    it(`round-trips record ${i}`, () => {
      const content = renderCanonicalBlockContent(r);
      expect(content.split('\n')[0]).toMatch(/^<!-- r2p:meta \{/);
      expect(content).not.toMatch(/^<!-- r2p:end/m);
      expect(parseCanonicalBlockContent(content)).toEqual(r);
    });
  });
  it('renders the header callouts', () => {
    expect(renderCanonicalBlockContent(records[0]).split('\n')[1]).toBe('> [!abstract] 기준 정리본 · gpt-5.4 · 2026-11-30 16:30');
    expect(renderCanonicalBlockContent(records[1]).split('\n')[1]).toBe('> [!abstract] 기준 정리본 · ChatGPT에서 붙여넣음 에서 승격 · 2026-12-01 09:00');
  });
  it('returns null for invalid meta', () => {
    expect(parseCanonicalBlockContent('본문만')).toBeNull();
    expect(parseCanonicalBlockContent('<!-- r2p:meta {"v":1,"format":"x","origin":{}} -->\n\n\n본문')).toBeNull();
  });
  it('keeps the structured summary null when the body does not match the grammar', () => {
    const r: CanonicalRecord = { ...records[0], markdown: '형식이 다른 본문', summary: null };
    const back = parseCanonicalBlockContent(renderCanonicalBlockContent(r));
    expect(back?.format).toBe('structured');
    expect(back?.summary).toBeNull();
  });
});

describe('entries in a full note', () => {
  const nastyText = [
    '# ChatGPT 답변',
    '## 결정',
    '- 베타는 1월',
    '',
    '```md',
    '## 코드 안',
    '```',
    '<!-- 일반 주석 -->',
    '<!-- r2p:end analyses -->',
    '<!-- r2p:end canonical -->',
    '<!-- r2p:entry-end an-20261201-1 -->',
    '<!-- r2p:entry {"id":"fake"} -->',
    '> 인용',
  ].join('\n');
  const analysis: AnalysisEntry = {
    id: 'an-20261201-1',
    origin: { kind: 'pasted', source: 'chatgpt', label: '검토용' },
    question: '이 회의의 결정은?\n두 번째 줄',
    date: '2026-12-01T09:00:00',
    model: null,
    text: nastyText,
  };
  const asked: AnalysisEntry = {
    id: 'an-20261201-2',
    origin: { kind: 'asked', model: 'gpt-5.4', scope: 'transcript' },
    question: null,
    date: '2026-12-01T10:00:00',
    model: 'gpt-5.4',
    text: '짧은 답',
  };

  it('renders the analysis header, preamble and original question', () => {
    const lines = renderAnalysisEntry(analysis).split('\n');
    expect(lines[1]).toBe('> [!note]+ 추가 분석 · ChatGPT에서 붙여넣음 (검토용) · 2026-12-01 09:00');
    expect(lines[2]).toBe('> **질문**: 이 회의의 결정은?');
    expect(lines[3]).toBe('>');
    expect(renderAnalysisEntry(asked).split('\n')[2]).toBe('> **질문**: (없음)');
  });
  it('round-trips an analysis whose text has headings, code fences, HTML comments and the end marker', () => {
    const base = newNote();
    const withEntries = base.replace(
      '<!-- r2p:begin analyses -->\n<!-- r2p:end analyses -->',
      `<!-- r2p:begin analyses -->\n${renderAnalysisEntry(analysis)}\n\n${renderAnalysisEntry(asked)}\n<!-- r2p:end analyses -->`,
    );
    const doc = parseMeetingNote('R2P/Meetings/2026/11/x.md', withEntries);
    expect(doc.warnings).toEqual([]);
    expect(doc.analyses).toEqual([analysis, asked]);
    expect(findBlocks(withEntries).map((b) => b.name)).toEqual(['canonical', 'analyses', 'history']);
  });
  it('round-trips history entries and re-parses structured previous summaries', () => {
    const prev = structuredRecord();
    const h1: HistoryEntry = { id: 'h-20261201-1', replacedAt: '2026-12-01T09:00:00', reason: 'reprocess', previous: prev };
    const h2: HistoryEntry = {
      id: 'h-20261201-2',
      replacedAt: '2026-12-01T09:30:00',
      reason: 'promote',
      previous: { origin: { kind: 'pipeline', model: 'm', at: '2026-12-01T08:00:00' }, format: 'markdown', markdown: nastyText, summary: null },
    };
    expect(renderHistoryEntry(h1).split('\n')[1]).toBe('> [!quote]- 이전 기준 정리본 · gpt-5.4 · 2026-12-01 09:00 교체 (재정리)');
    expect(renderHistoryEntry(h2).split('\n')[1]).toContain('교체 (승격)');
    const text = newNote().replace(
      '<!-- r2p:begin history -->\n<!-- r2p:end history -->',
      `<!-- r2p:begin history -->\n${renderHistoryEntry(h2)}\n\n${renderHistoryEntry(h1)}\n<!-- r2p:end history -->`,
    );
    const doc = parseMeetingNote('R2P/Meetings/2026/11/x.md', text);
    expect(doc.history).toEqual([h2, h1]);
  });
  it('skips a broken entry with a warning', () => {
    const text = newNote().replace(
      '<!-- r2p:begin analyses -->\n<!-- r2p:end analyses -->',
      `<!-- r2p:begin analyses -->\n<!-- r2p:entry {oops} -->\n> x\n<!-- r2p:entry-end y -->\n\n${renderAnalysisEntry(asked)}\n<!-- r2p:end analyses -->`,
    );
    const doc = parseMeetingNote('R2P/Meetings/2026/11/x.md', text);
    expect(doc.analyses).toEqual([asked]);
    expect(doc.warnings.length).toBeGreaterThan(0);
  });
});

describe('originLabel', () => {
  it('labels every origin kind', () => {
    expect(originLabel({ kind: 'pasted', source: 'claude', label: null })).toBe('Claude에서 붙여넣음');
    expect(originLabel({ kind: 'pasted', source: 'other', label: '메모' })).toBe('외부에서 붙여넣음 (메모)');
    expect(originLabel({ kind: 'asked', model: 'gpt-5.4', scope: 'summary' })).toBe('플러그인 질문 (gpt-5.4, 정리본)');
    expect(originLabel({ kind: 'asked', model: 'gpt-5.4', scope: 'transcript' })).toBe('플러그인 질문 (gpt-5.4, 전사)');
  });
});

describe('summary_speakers', () => {
  it('parses generic and ignores unknown values', () => {
    const base = '---\ntype: meeting\ntitle: t\ndate: 2026-11-30\n';
    const doc = (extra: string) => parseMeetingNote('R2P/Meetings/2026/11/x.md', `${base}${extra}---\n# t\n`);
    expect(doc('summary_speakers: generic\n').frontmatter.summarySpeakers).toBe('generic');
    expect(doc('summary_speakers: other\n').frontmatter.summarySpeakers).toBeUndefined();
    expect(doc('').frontmatter.summarySpeakers).toBeUndefined();
  });
});
