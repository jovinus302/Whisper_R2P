#!/usr/bin/env node
// Phase 0 feasibility probe for the LLM gateway (audio transcription etc.).
// Usage: node scripts/live-gateway.mjs [--aac=f.aac] [--m4a=f.m4a] [--mp3=f.mp3] [--wav=f.wav]
//          [--prompt-wav=f.wav] [--prompt-words="Word1, Word2"] [--ladder=a.aac,b.aac,...] [--only=1,2,...]
// Reads ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY from ./.env (cwd) or the environment. Never prints the key.
// --ladder: files in ascending size; stops at the first failure. Node 18+, no dependencies.
import fs from 'node:fs';
import path from 'node:path';

const env = { ...process.env };
try {
  for (const l of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"?([^"]*)"?\s*$/);
    if (m) env[m[1]] = m[2]; // .env wins over ambient env
  }
} catch {}
const BASE = (env.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '');
const KEY = env.ANTHROPIC_API_KEY;
if (!BASE || !KEY) { console.error('Missing ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY'); process.exit(2); }

const args = Object.fromEntries(process.argv.slice(2).filter(a => a.startsWith('--')).map(a => { const i = a.indexOf('='); return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)]; }));
const only = args.only ? String(args.only).split(',').map(Number) : null;
const want = n => !only || only.includes(n);
const MODEL = 'gemini/gemini-3.5-transcribe';
const MIME = { aac: 'audio/aac', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
const redact = s => String(s).split(KEY).join('***');
const short = (s, n = 400) => redact(s).replace(/\s+/g, ' ').slice(0, n);

async function call(url, init, timeoutMs = 600000) {
  const t0 = Date.now();
  try {
    const r = await fetch(BASE + url, { ...init, signal: AbortSignal.timeout(timeoutMs), headers: { authorization: 'Bearer ' + KEY, ...(init.headers || {}) } });
    const text = await r.text();
    return { status: r.status, ms: Date.now() - t0, text, headers: r.headers };
  } catch (e) { return { status: 'ERR', ms: Date.now() - t0, text: String(e.cause?.code || e.message), headers: new Headers() }; }
}

function transcribe(file, { fields = {}, mime, filename } = {}) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).slice(1).toLowerCase();
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime ?? MIME[ext] ?? 'application/octet-stream' }), filename ?? path.basename(file));
  fd.append('model', MODEL);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return call('/v1/audio/transcriptions', { method: 'POST', body: fd });
}
const mb = f => (fs.statSync(f).size / 1048576).toFixed(1) + 'MB';
function log(q, label, r, extra = '') { console.log(`[Q${q}] ${label}: HTTP ${r.status} ${(r.ms / 1000).toFixed(1)}s ${extra}\n      ${short(r.text)}`); }

const clip = args.wav || args.aac || args.mp3 || args.m4a;

// Q1/Q3: baseline + response formats
if (want(1) && clip) log(1, `default json (${path.basename(clip)})`, await transcribe(clip, { fields: { language: 'ko' } }));
if (want(3) && clip) for (const f of ['json', 'text', 'verbose_json', 'srt']) log(3, `response_format=${f}`, await transcribe(clip, { fields: { response_format: f } }));
if (want(3) && clip) log(3, 'verbose_json + timestamp_granularities[]=segment', await transcribe(clip, { fields: { response_format: 'verbose_json', 'timestamp_granularities[]': 'segment' } }));

// Q2: formats
if (want(2)) {
  for (const k of ['aac', 'm4a', 'mp3', 'wav']) if (args[k]) log(2, `format ${k} (${mb(args[k])})`, await transcribe(args[k], { fields: { language: 'ko' } }));
  if (args.aac) {
    for (const [mime, fn] of [['audio/aac', 'x.aac'], ['audio/x-aac', 'x.aac'], ['application/octet-stream', 'x.aac'], ['audio/aac', 'x.bin'], ['audio/mpeg', 'x.aac'], ['audio/mp4', 'x.m4a']])
      log(2, `aac bytes with Content-Type=${mime} filename=${fn}`, await transcribe(args.aac, { mime, filename: fn }));
  }
}

// Q4: language / prompt
if (want(4) && clip) {
  log(4, 'language=ko', await transcribe(clip, { fields: { language: 'ko' } }));
  log(4, 'language=xx (invalid)', await transcribe(clip, { fields: { language: 'xx' } }));
  log(4, 'prompt=glossary (plain)', await transcribe(clip, { fields: { language: 'ko', prompt: 'Glossary: Obsidian, Whisper' } }));
  if (args['prompt-wav']) {
    log(4, 'proper noun WITHOUT prompt', await transcribe(args['prompt-wav'], { fields: { language: 'ko' } }));
    log(4, `proper noun WITH prompt "${args['prompt-words']}"`, await transcribe(args['prompt-wav'], { fields: { language: 'ko', prompt: args['prompt-words'] } }));
  }
}

// Q5: size/duration ladder
if (want(5) && args.ladder) {
  for (const f of String(args.ladder).split(',')) {
    const r = await transcribe(f, { fields: { language: 'ko' } });
    let n = ''; try { n = 'chars=' + (JSON.parse(r.text).text || '').length; } catch {}
    log(5, `${path.basename(f)} ${mb(f)}`, r, n);
    if (r.status !== 200) { console.log('      -> failure, stopping ladder'); break; }
  }
}

// Q6: chat-completions audio input (fallback path). --chat-ladder=a.aac,b.aac probes size on this path.
function chat(f, model = 'gemini/gemini-3.5-flash', maxTokens = 300, fmt) {
  const ext = fmt || path.extname(f).slice(1);
  const body = { model, max_tokens: maxTokens, messages: [{ role: 'user', content: [{ type: 'text', text: 'Transcribe this audio verbatim.' }, { type: 'input_audio', input_audio: { data: fs.readFileSync(f).toString('base64'), format: ext } }] }] };
  return call('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
const chatText = r => { try { return JSON.parse(r.text).choices[0].message.content; } catch { return r.text; } };
function logChat(label, r) { console.log(`[Q6] ${label}: HTTP ${r.status} ${(r.ms / 1000).toFixed(1)}s
      ${short(chatText(r))}`); }
if (want(6)) {
  if (args.wav || clip) logChat('gemini-3.5-flash input_audio', await chat(args.wav || clip, 'gemini/gemini-3.5-flash', 1000));
  if (args.wav || clip) logChat('gemini-3.5-transcribe via chat', await chat(args.wav || clip, 'gemini/gemini-3.5-transcribe', 1000));
  for (const k of ['aac', 'm4a', 'mp3']) if (args[k]) logChat(`flash format ${k}`, await chat(args[k], 'gemini/gemini-3.5-flash', 1000));
  // aac / m4a bytes mislabeled with a format the gateway accepts (does upstream sniff the container?)
  for (const k of ['aac', 'm4a']) if (args[k]) for (const fmt of ['mp3', 'wav']) logChat(`flash ${k} bytes labeled format=${fmt}`, await chat(args[k], 'gemini/gemini-3.5-flash', 1000, fmt));
  if (args['chat-ladder']) for (const f of String(args['chat-ladder']).split(',')) {
    const r = await chat(f, 'gemini/gemini-3.5-flash', 200, args['chat-label']);
    logChat(`flash ladder ${path.basename(f)} ${mb(f)}`, r);
    if (r.status !== 200) { console.log('      -> failure, stopping ladder'); break; }
  }
}

// Q7: structured output
if (want(7)) {
  const msg = [{ role: 'user', content: 'Return JSON with keys title (string) and items (array of strings) for a meeting about release dates.' }];
  const schema = { type: 'json_schema', json_schema: { name: 'mins', strict: true, schema: { type: 'object', properties: { title: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } }, required: ['title', 'items'], additionalProperties: false } } };
  for (const [label, rf] of [['json_schema', schema], ['json_object', { type: 'json_object' }]])
    log(7, `gpt-5.4 response_format=${label}`, await call('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.4', max_completion_tokens: 400, messages: msg, response_format: rf }) }));
}

// Q8: CORS preflight
if (want(8)) {
  const r = await call('/v1/audio/transcriptions', { method: 'OPTIONS', headers: { origin: 'https://example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } });
  console.log(`[Q8] OPTIONS preflight: HTTP ${r.status}`);
  for (const [k, v] of r.headers) if (k.startsWith('access-control') || k === 'vary' || k === 'allow') console.log(`      ${k}: ${short(v)}`);
  console.log(`      body: ${short(r.text, 150)}`);
}
