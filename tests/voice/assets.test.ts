import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VOICE_ASSETS, VoiceAssetError, VoiceAssets, type AssetIO, type VoiceAssetSpec } from '../../src/voice/assets';

const sha = async (d: ArrayBuffer): Promise<string> => createHash('sha256').update(new Uint8Array(d)).digest('hex');
const bytesOf = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;

class MemIO implements AssetIO {
  files = new Map<string, ArrayBuffer>();
  log: string[] = [];
  async exists(p: string) {
    return this.files.has(p);
  }
  async readBinary(p: string) {
    const f = this.files.get(p);
    if (!f) throw new Error('missing');
    return f;
  }
  async writeBinary(p: string, d: ArrayBuffer) {
    this.log.push(`write ${p}`);
    this.files.set(p, d);
  }
  async rename(a: string, b: string) {
    this.log.push(`rename ${a} -> ${b}`);
    this.files.set(b, this.files.get(a)!);
    this.files.delete(a);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async mkdirp() {}
}

async function specFor(name: string, text: string): Promise<VoiceAssetSpec> {
  const b = bytesOf(text);
  return { name, label: name, bytes: b.byteLength, sha256: await sha(b) };
}

describe('VoiceAssets', () => {
  it('pins the real model and wasm by size and SHA-256', () => {
    expect(VOICE_ASSETS.map((a) => a.name)).toEqual(['campplus_zh_en_16k_advanced.onnx', 'ort-wasm-simd-threaded.wasm']);
    for (const a of VOICE_ASSETS) {
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(a.bytes).toBeGreaterThan(1_000_000);
    }
  });

  it('downloads through a .part file that is renamed only after size and hash match', async () => {
    const specs = [await specFor('a.bin', 'model-bytes'), await specFor('b.wasm', 'wasm-bytes-here')];
    const io = new MemIO();
    const assets = new VoiceAssets(io, 'p/voice', sha, specs);
    const fetched: string[] = [];
    await assets.download('https://x/rel', async (u) => {
      fetched.push(u);
      return bytesOf(u.endsWith('a.bin') ? 'model-bytes' : 'wasm-bytes-here');
    });
    expect(fetched).toEqual(['https://x/rel/a.bin', 'https://x/rel/b.wasm']);
    expect(io.log.filter((l) => l.startsWith('rename'))).toEqual(['rename p/voice/a.bin.part -> p/voice/a.bin', 'rename p/voice/b.wasm.part -> p/voice/b.wasm']);
    expect(io.files.has('p/voice/a.bin.part')).toBe(false);
    expect(await assets.check()).toEqual({ ok: true });
    // valid files are not downloaded again
    await assets.download('https://x/rel', async () => {
      throw new Error('should not fetch');
    });
  });

  it('rejects a download with the wrong hash or size and writes nothing under the final name', async () => {
    const specs = [await specFor('a.bin', 'model-bytes')];
    const io = new MemIO();
    const assets = new VoiceAssets(io, 'p/voice', sha, specs);
    await expect(assets.download('u', async () => bytesOf('model-byteX'))).rejects.toMatchObject({ reason: 'hash' });
    await expect(assets.download('u', async () => bytesOf('short'))).rejects.toMatchObject({ reason: 'size' });
    expect(io.files.size).toBe(0);
    await expect(
      assets.download('u', async () => {
        throw new Error('offline');
      }),
    ).rejects.toBeInstanceOf(VoiceAssetError);
  });

  it('never loads a file whose hash differs (manual install of a wrong file)', async () => {
    const specs = [await specFor('a.bin', 'model-bytes'), await specFor('b.wasm', 'wasm-bytes-here')];
    const io = new MemIO();
    io.files.set('p/voice/a.bin', bytesOf('model-bytes'));
    io.files.set('p/voice/b.wasm', bytesOf('wasm-bytes-HERE')); // same size, other content
    const assets = new VoiceAssets(io, 'p/voice', sha, specs);
    expect(await assets.check()).toEqual({ ok: false, reason: 'hash', file: 'b.wasm' });
  });

  it('check reports a missing file', async () => {
    const specs = [await specFor('a.bin', 'model-bytes')];
    expect(await new VoiceAssets(new MemIO(), 'p/voice', sha, specs).check()).toEqual({ ok: false, reason: 'missing', file: 'a.bin' });
  });
});
