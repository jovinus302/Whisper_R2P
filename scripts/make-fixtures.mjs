// Regenerates the small synthetic audio fixtures in tests/fixtures/.
// Usage: node scripts/make-fixtures.mjs
// Everything is synthetic (noise bursts / silence); nothing comes from real recordings.
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'tests', 'fixtures');
mkdirSync(outDir, { recursive: true });

function ffmpeg(args) {
  execFileSync(ffmpegPath, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { stdio: 'inherit' });
}

/**
 * Expression: loud noise-like signal that is digitally silent inside the given [start,end) seconds ranges.
 * (A sum of incommensurate sines is hard to compress, so loud frames encode large; silence encodes tiny.)
 */
export function gatedSignal(silences) {
  const gate = silences.map(([a, b]) => `between(t,${a},${b})`).join('+') || '0';
  return `(1-min(1,${gate}))*0.3*(sin(2*PI*441*t)+sin(2*PI*1873*t+sin(t*37))+sin(2*PI*3119*t*(1+0.1*sin(t*5)))+sin(2*PI*5557*t))`;
}

/** Planted digital silences (seconds) in tone-silence.m4a. Mirrored in tests/audio/fixtures.ts. */
export const TONE_SILENCES = [
  [11, 13.5],
  [16.5, 19],
];

// (a) ~30 s, 48 kHz mono AAC-LC, ~32 kb/s, moov at the end (ffmpeg default).
ffmpeg([
  '-f', 'lavfi', '-i', `aevalsrc='${gatedSignal(TONE_SILENCES)}':s=48000:d=30`,
  '-ac', '1', '-c:a', 'aac', '-b:a', '32k',
  join(outDir, 'tone-silence.m4a'),
]);

// (a2) same material with moov at the start (+faststart).
ffmpeg([
  '-f', 'lavfi', '-i', `aevalsrc='${gatedSignal(TONE_SILENCES)}':s=48000:d=30`,
  '-ac', '1', '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart',
  join(outDir, 'tone-silence-faststart.m4a'),
]);

// (d) non-AAC files for rejection tests.
ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:r=8000:d=0.5', '-ac', '1', join(outDir, 'tiny.wav')]);
ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:r=8000:d=1', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '16k', join(outDir, 'tiny.mp3')]);

for (const f of ['tone-silence.m4a', 'tone-silence-faststart.m4a', 'tiny.wav', 'tiny.mp3']) {
  console.log(f, statSync(join(outDir, f)).size, 'bytes');
}
// The >2 h fixture is NOT stored; tests generate it into a temp dir (see tests/audio/fixtures.ts).
