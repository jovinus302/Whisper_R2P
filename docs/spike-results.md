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
