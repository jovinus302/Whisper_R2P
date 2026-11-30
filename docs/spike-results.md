# Phase 0 spike results (PC side): LLM gateway audio feasibility

Date: 2026-11-30. Probe: `scripts/live-gateway.mjs` (Node 18+, no deps, reads `.env`, prints no secrets).
Test audio: synthetic Korean speech from the gateway TTS (`gemini/gemini-2.5-flash-preview-tts`, voice `kore`, 24 kHz mono, ~15.6 s), looped/re-encoded with ffmpeg for size tests. One real multi-speaker Korean meeting recording (~18 min, 48 kHz mono AAC-LC 128 kbps m4a, ~17.5 MB) was also used; no content from it is recorded here.

## Headline

`POST /v1/audio/transcriptions` is **unusable with this key right now**: every request, for every format/field/size, returns `403 pricing_unavailable` ("billable usage and model pricing must be available while a budget limit applies") before any audio is parsed. This is a gateway/budget configuration issue (the model has no price registered for that endpoint), not a client issue. Other transcription model ids (`whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`) return `403 model_not_allowed`.

**Chat-completions with `input_audio` works and transcribes Korean very well** (including `gemini/gemini-3.5-transcribe` itself used through `/v1/chat/completions`). So the plugin should target chat-completions, unless the gateway admin fixes pricing for the transcriptions endpoint.

## Answers

| # | Question | Result | Evidence |
|---|---|---|---|
| 1 | Does `/v1/audio/transcriptions` + `gemini/gemini-3.5-transcribe` transcribe Korean? | **Not testable: 403** `pricing_unavailable`. Via `/v1/chat/completions` (HTTP 200, 2.9 s for 15 s audio) it transcribes accurately. | TTS input vs chat output are identical apart from punctuation: input "...다음 분기 출시 일정입니다. 개발팀은 이번 주 금요일까지 테스트를 마치기로 했습니다..." output "안녕하세요, 오늘 회의를 시작하겠습니다. 첫 번째 안건은 다음 분기 출시 일정입니다. 개발팀은 이번 주 금요일까지 테스트를 마치기로 했습니다..." |
| 2 | Accepted upload formats (aac/m4a/mp3/wav) and Content-Type/filename | **Transcriptions: not testable (403 for all, all content-type/filename combos).** Chat `input_audio`: the `format` field only accepts `wav` and `mp3` (`aac` and `m4a` labels give 400 "Valid formats are: [wav, mp3]"). But the bytes are sniffed upstream: raw ADTS `.aac` (re-wrapped from m4a with `-c:a copy`) and `.m4a` bytes sent with `format: "mp3"` or `"wav"` returned HTTP 200 with a correct transcript. | Real 17.5 MB m4a and its ADTS re-wrap both succeeded this way. |
| 3 | Response shape / timestamps | Transcriptions: **not testable** (`json`, `text`, `verbose_json`, `srt`, `diarized_json`, `timestamp_granularities[]=segment` all 403). Chat returns plain text only. No native segment/word timestamps observed anywhere. Timestamps and speaker labels can only be obtained by prompting a chat model (see below). | |
| 4 | `language=ko` and `prompt=` fields | **Not testable** on transcriptions (403 is returned before field validation). Over chat, language/glossary hints must go in the text prompt (not verified for spelling influence). | |
| 5 | Limits | Transcriptions: not testable. **Chat path** (flash model, ADTS aac labeled mp3): 8.1 MB / 10 min OK 8.2 s; 14.5 MB / 60 min (32 kbps) OK 15.7 s; 21 MB / 26 min OK 8.9 s; real 17.5 MB / 17.9 min OK (see below); **50 MB / 62 min: `413 request_too_large` ("request body is too large")**. The 413 comes from the gateway on JSON body size (audio is base64, +33%). Ceiling is somewhere between 21 MB and 50 MB raw; duration alone was not a limit up to 60 min. The exact ceiling was not bisected. | |
| 6 | Chat fallback with `gemini/gemini-3.5-flash` `input_audio` | **Works** (HTTP 200). Also works with `gemini/gemini-3.5-transcribe` and `gemini/gemini-3.8-flash`. | |
| 7 | Structured output with `gpt-5.4` | `json_schema` (strict) **accepted**, HTTP 200, valid JSON matching the schema. `json_object` also accepted. | |
| 8 | CORS preflight | `OPTIONS /v1/audio/transcriptions` with `Origin: https://example.com` returns **404** `{"error":{"code":"not_found","message":"OPTIONS ... is not served by this gateway"}}` and **no `access-control-*` headers**. Browser `fetch` from a web origin will fail the preflight; the Obsidian plugin must use `requestUrl` (native HTTP, no CORS), not `fetch`. | |

## Real-recording results (generic only)

- A real ~18-minute, 8-speaker Korean m4a (17.5 MB) went through as **one chat request** with no size error. Latency 12-21 s with `gemini/gemini-3.5-transcribe`, 50-63 s with the flash models when asked for speaker-labelled output. About 27k prompt tokens (about 25 tokens per second of audio).
- The original m4a and the ADTS re-wrap (no re-encode) were both accepted, but the **plain transcripts were not equivalent in completeness**: the transcribe model returned noticeably less text for the m4a (about half; deterministic across 2 runs) than for the aac (varied between runs), and both omitted some passages (short interjections and some content). Treat plain transcripts from the transcribe model as condensed/lossy.
- Prompted speaker diarization via chat works on `gemini/gemini-3.5-flash` and `gemini/gemini-3.8-flash`: lines of the form `[mm:ss] 화자N: text`. They found 6 to 8 distinct speakers, with the dominant speaker consistent; turn boundaries and timestamps looked plausible (last timestamp near the true end). Speaker numbering is not guaranteed stable across chunks, and timestamps are relative to the chunk. `gemini/gemini-3.5-transcribe` ignores the speaker-label instruction and returns plain text.
- Quality notes: English product terms are kept in Latin script or transliterated inconsistently; unusual proper nouns are misspelled in varying ways between runs and models; the flash models produced the fullest text (about 2x the characters of the transcribe model).

## Recommendation for the plugin

1. Use `POST /v1/chat/completions` with `input_audio`, not `/v1/audio/transcriptions`, until the pricing 403 is resolved by the gateway admin. Re-run `node scripts/live-gateway.mjs` to retest the transcriptions endpoint (Q1-Q5 will start working once fixed).
2. Chunks: re-wrapped ADTS `.aac` (no re-encode) is fine; send the bytes with `format: "mp3"` (or `"wav"`), since the gateway only validates the label. Recommended chunk: **5-10 minutes, about 5-10 MB** (8-10 MB / 10 min took about 8 s). Whole 18-minute files also work, but long single-request outputs are more likely to be condensed; shorter chunks plus overlap are safer for completeness. Stay well below 20 MB raw per request (the 50 MB request was rejected with 413).
3. For speaker-labelled minutes, prompt `gemini/gemini-3.5-flash` or `gemini/gemini-3.8-flash` for `[mm:ss] 화자N:` turns per chunk and offset timestamps by the chunk start; reconcile speaker identities across chunks in a later pass (or let the user name speakers).
4. For structured minutes/summary use `gpt-5.4` with `response_format: json_schema` (works).
5. Use Obsidian `requestUrl` for all gateway calls (no CORS on the gateway).

## Surprising / not determined

- The ambient `ANTHROPIC_API_KEY` in the shell environment differs from the one in `.env` (the ambient one gave 401); the probe lets `.env` win.
- `input_audio.format` accepts only `wav` and `mp3`, but content is sniffed.
- Not determined: any transcriptions-endpoint behavior (formats, response shapes, timestamps, `language`, `prompt`, size ceiling); whether a glossary prompt influences spelling of proper nouns; the exact body-size ceiling between 21 MB and 50 MB; speaker diarization accuracy against a reference (only plausibility was judged).

## 2026-11-30: transcription and summary quality measurements (generic only)

All figures come from one real ~18-minute Korean meeting recording (7 reference speakers, one of them dominant) with a hand-labelled reference. Nothing from the recording (content, names, file name, per-speaker times) is recorded here. "Dominant speaker" and "minor speakers" are the only speaker terms used. Single meeting, so treat every number as indicative.

### Evaluation method

- `scripts/eval-transcript.mjs` aligns a transcript to the reference at character level in time bands, finds the optimal speaker mapping, and prints metrics only (no transcript text).
- Metrics: speaker accuracy one-to-one (each reference speaker maps to one label), merged-label accuracy (several labels may map to one speaker), per-speaker mean over speakers with 50+ reference chars ("macro-min-50"), label purity (share of a label's chars from its main speaker), coverage (recall), precision, sentence omissions (all / short / long), +-20 s boundary windows, label drift per segment, position profile (early/middle/late third: hyp/ref chars and coverage), and run-to-run agreement.
- A **clean run**: every label with 100+ chars is at least 80% one speaker, and the per-speaker mean is at least 95%.
- Reference limits: few turn timestamps (alignment is banded, not exact); the reference's own recognition errors cap coverage near 90%; speakers with few chars are noisy; backchannels and overlapping speech are not in the reference.
- Rerun (placeholders):
  - `node scripts/e2e-transcribe.mjs <audio.m4a> <outDir> [--max-seconds 900] [--max-bytes 20000000] [--overlap 8] [--max-tokens n] [--timeout-ms n] [--model m] [--glossary a,b] [--redo i,j] [--restart] [--fake-413-over B]`
  - `node scripts/eval-transcript.mjs --ref <reference.txt> --hyp <outDir>/transcript.md [--hyp ...] [--job <job.json>] [--out report.json]` (`--job` takes the real segment boundaries from a stored job)
  - `node scripts/restitch.mjs <jobDir|job.json> <out.md>` (re-stitch stored segments offline, no gateway calls)
  - `node scripts/eval-identity.mjs <audio.m4a> <jobDir|job.json> <out.md> [--clip-sec 8] [--max-clips 2]`
  - `node scripts/eval-summary.mjs <transcript.txt> --out <dir> [--runs 5] [--label name] [--glossary "a,b"] [--reference ref.txt] [--rescore [--rejudge]]`

### Baseline (5-minute segments, 3 runs)

One-to-one accuracy 94.8%, per-speaker mean 73.9%, coverage 88.4%, precision 87.3%, 1 drifting segment per run. The dominant speaker was attributed 96-99% correctly; minor speakers were merged or split in every run, and which pair was confused varied from run to run.

### Stitch bug

An utterance timestamped just before a cut and carrying no anchor was dropped whole. The fix (back-off anchor, 2 s slack past the cut) recovered coverage in the affected run from 86.7% to 89.5% at a precision cost of 0.3 pp or less. LLM timestamps have a median error of about 1 s, so 2 s matches the measurement error.

### Segment length (controlled: 6 interleaved runs per setting, code frozen)

| setting | clean runs | one-to-one % (mean) | coverage % (mean) | wall s per run |
|---|---|---|---|---|
| 300 s | 0/6 | 92.4 | 88.8 | 116 |
| 600 s | 1/6 | 97.4 | 85.3 (one truncated segment) | 78 |
| 735 s cut | 2/6 | 96.7 | 88.7 | 72 |
| 900 s cut | 5/6 | 98.7 | 88.9 | 79 |
| whole file (18 min) | 4/6 | 93.9 | 77.0 | 56 |

- Coverage is about 89% at every segmented length. Whole-file had 2 degenerate or truncated runs in 6 (and 1 truncation in 6 earlier runs). A 24-minute single request collapsed in 2 of 5 runs.
- Pooled with earlier batches, 300 s was clean in 0 of 12 runs and the 900 s cut in 6 of 9. The differences among 735 s, 900 s and whole-file are not statistically distinguishable at these counts.
- Lesson: an earlier, uncontrolled batch (code edited mid-run, settings not interleaved) pointed the wrong way. Interleave settings and freeze the code.
- Gateway body ceiling (synthetic WAV bisection): 24.6 MB raw audio (32.8 MB base64 body) accepted, 26.4 MB raw (35.3 MB body) rejected with 413. A 30-minute segment at 128 kb/s (about 29 MB) therefore cannot be sent.
- Decision: defaults 900 s / 20 MB; clamps 5-1800 s and at most 24 MB per segment. Wall time is about 80 s per 18-minute recording versus about 116-139 s at 300 s. Completion is about 1.9k tokens per 5 minutes of audio.

### Fallbacks

- Size refusal: split the segment in halves (at most 2 levels), learn a byte ceiling only from a real 413, and pre-split later pending segments above it.
- Truncated reply: keep the usable prefix and request only the remainder. Collapsed reply: retry once, then halves.
- Cost bound: extra audio sent is at most the recording length per run.
- Quality flags are `truncated` and `collapsed` only. Other heuristics were dropped because they had no true positive in any stored run.
- `maxTokens` and the request timeout are derived from segment duration.
- Offline replay over all stored runs flagged only the runs that were truly truncated or collapsed.
- Live: a simulated 413 worked, including resume and redo. Forcing tiny token limits terminated with at most 2.75x the requests but could end with a partial transcript. A clean truncation-with-usable-prefix was not observed live (unit-tested only).
- Pitfall found: a fractional timeout made `AbortSignal.timeout` throw, which surfaced as a "network" error.

### Speaker identity across segments

- Root cause: the model cannot hear the same voice across a cut, so a text roster cannot fix it. Roster notes and a prefer-new-label rule showed no reliable gain (kept as options, off by default).
- Voice-clip grouping (one extra request with 24-36 s of audio clips) raised merged-label accuracy from 94.6-96.2% to 98.6-99.0% in 9/9 runs and removed wrong label sharing. With 8 s x 2 clips it split the dominant speaker in 4/9 runs. With 12 s x 3 clips, 7/9 passed, with one split and one false merge. Not wired into the app.
- Proposed guards, untested: two requests must agree; never split off a segment's largest unit of the dominant label; units linked by overlap are forced together.

### Summary faithfulness (5 runs before/after on one fixed transcript, LLM judge)

| metric (mean per run) | before | after |
|---|---|---|
| unsupported items | 8.2 | 0.4 |
| silent corrections | 4.6 | 1.6 |
| invented dates | 1.4 | 0.8 |
| invented owners | 0.6 | 0.2 |
| visible uncertainty markers | 0.4 | 4.8 |
| action items | 5.6 | 7.0 |

With a 5-term glossary: about 4.6 licensed normalisations per run and 0 unsupported items. Limits: the summariser cannot know which terms were misheard (about 0.8 of about 7 known mishearings flagged per run); the LLM judge is noisy; the glossary effect at transcription time was not measured on audio.

### Robustness

- A prose or refusal reply fails the segment (the error message carries no reply text). JSON replies and cut-off timestamps are parsed; loops of up to 40 words are collapsed; a silent segment keeps continuity; text is NFC-normalised; an empty or tiny transcript is not summarised.
- Live: noise gave a roster only. Pure digital silence produced invented speech before the no-speech line was added to the prompt and none after it for a first segment. A silent clip sent as a continuation with notes still got one invented utterance (open).

### Models

- Only Gemini models accept `input_audio` on this gateway; GPT, Claude and Grok models reject it. `gemini-3.5-transcribe` ignores the structured format, and `gemini-3.1-flash-lite` is far worse.
- `gemini-3.8-flash` has about equal accuracy but is 2-5x slower, and one segment ran away in a loop in 3 runs without the quality flags catching it.
- Summaries: `gpt-6-sol` is indistinguishable from `gpt-5.4` at 4 runs; `gpt-6.1-sol` is 2x slower; Gemini is worse; Claude models reject the structured-output formats the summariser requests. Defaults unchanged.

### Unmeasured / open

- Only one meeting, with one dominant speaker.
- Meetings of 30+ minutes (3+ segments at 900 s): cross-boundary identity is still exposed.
- Tablet memory and long requests on device with about 20 MB audio bodies.
- Truncation rate of 15-minute segments at scale; detection of run-away output.
- Overlapping speech (the reference cannot show it) and short backchannels (15-25% of short sentences unmatched at every length).
- Glossary effect at transcription time.
