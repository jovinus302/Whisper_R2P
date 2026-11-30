const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CODES: number[] = Array.from(ALPHABET, (c) => c.charCodeAt(0));
const PAD = 61; // '='
/** Bytes per chunk; must be a multiple of 3 so padding only appears in the last chunk. */
const CHUNK_BYTES = 3 * 8192;

/**
 * Standard base64 (with padding) without Node-only APIs (no Buffer, no btoa on huge strings).
 * Works in Obsidian mobile; builds the output in chunks so ~15 MB inputs do not overflow the call stack.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const len = bytes.length;
  for (let start = 0; start < len; start += CHUNK_BYTES) {
    const end = Math.min(start + CHUNK_BYTES, len);
    const n = end - start;
    const full = n - (n % 3);
    const out = new Array<number>(Math.ceil(n / 3) * 4);
    let o = 0;
    let i = start;
    const fullEnd = start + full;
    for (; i < fullEnd; i += 3) {
      const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out[o++] = CODES[(v >> 18) & 63];
      out[o++] = CODES[(v >> 12) & 63];
      out[o++] = CODES[(v >> 6) & 63];
      out[o++] = CODES[v & 63];
    }
    const rem = end - i;
    if (rem === 1) {
      const v = bytes[i] << 16;
      out[o++] = CODES[(v >> 18) & 63];
      out[o++] = CODES[(v >> 12) & 63];
      out[o++] = PAD;
      out[o++] = PAD;
    } else if (rem === 2) {
      const v = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out[o++] = CODES[(v >> 18) & 63];
      out[o++] = CODES[(v >> 12) & 63];
      out[o++] = CODES[(v >> 6) & 63];
      out[o++] = PAD;
    }
    parts.push(String.fromCharCode.apply(null, out));
  }
  return parts.join('');
}
