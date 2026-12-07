# Generates tests/voice/fixtures/fbank-vectors.json: expected Kaldi fbank (kaldi-native-fbank) for SYNTHETIC signals
# (sines, chirps, noise, a harmonic "voiced" tone, silence). The TypeScript test rebuilds the same signals from the specs.
# usage (needs numpy + kaldi-native-fbank):  python -I scripts/voice/make-fbank-vectors.py
import base64
import json
import math
import os

import kaldi_native_fbank as knf
import numpy as np

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'tests', 'voice', 'fixtures', 'fbank-vectors.json')
SR = 16000


def xorshift(seed, n):
    s = seed & 0xFFFFFFFF
    out = []
    for _ in range(n):
        s ^= (s << 13) & 0xFFFFFFFF
        s ^= s >> 17
        s ^= (s << 5) & 0xFFFFFFFF
        out.append(s / 4294967296.0 * 2 - 1)
    return out


def signal(spec):
    n = int(round(spec['seconds'] * SR))
    t = [i / SR for i in range(n)]
    k = spec['kind']
    if k == 'sine':
        x = [spec['amp'] * math.sin(2 * math.pi * spec['freq'] * u) + spec.get('dc', 0) for u in t]
    elif k == 'chirp':
        f0, f1, T = spec['f0'], spec['f1'], spec['seconds']
        x = [spec['amp'] * math.sin(2 * math.pi * (f0 * u + (f1 - f0) * u * u / (2 * T))) for u in t]
    elif k == 'noise':
        x = [spec['amp'] * v for v in xorshift(spec['seed'], n)]
    elif k == 'voiced':
        nz = xorshift(spec['seed'], n)
        x = []
        for u, z in zip(t, nz):
            env = 0.5 + 0.5 * math.sin(2 * math.pi * 3 * u)
            h = sum(math.sin(2 * math.pi * spec['f0'] * j * u) / j for j in range(1, 21))
            x.append(spec['amp'] * (env * h + 0.05 * z))
    elif k == 'zero':
        x = [0.0] * n
    else:
        raise ValueError(k)
    return np.array(x, dtype=np.float32)


def fbank(x):
    o = knf.FbankOptions()
    o.frame_opts.dither = 0
    o.frame_opts.snip_edges = False
    o.frame_opts.samp_freq = SR
    o.mel_opts.num_bins = 80
    o.mel_opts.low_freq = 20
    o.mel_opts.high_freq = -400
    f = knf.OnlineFbank(o)
    f.accept_waveform(SR, x.tolist())
    f.input_finished()
    m = np.stack([f.get_frame(i) for i in range(f.num_frames_ready)]).astype(np.float64)
    return m


SPECS = [
    dict(name='sine-440', kind='sine', freq=440, amp=0.5, seconds=0.6),
    dict(name='sine-3000-dc', kind='sine', freq=3000, amp=0.1, dc=0.05, seconds=0.6),
    dict(name='chirp', kind='chirp', f0=100, f1=7000, amp=0.3, seconds=0.6),
    dict(name='noise', kind='noise', seed=12345, amp=0.2, seconds=0.6),
    dict(name='voiced', kind='voiced', f0=120, amp=0.08, seed=777, seconds=1.0),
    dict(name='quiet-noise', kind='noise', seed=99, amp=0.0001, seconds=0.5),
    dict(name='silence', kind='zero', seconds=0.3),
]
res = []
for s in SPECS:
    m = fbank(signal(s))
    m = m - m.mean(axis=0, keepdims=True)  # global-mean normalisation
    res.append(dict(spec=s, frames=int(m.shape[0]), data=base64.b64encode(m.astype('<f4').tobytes()).decode()))
json.dump(res, open(OUT, 'w'), separators=(',', ':'))
print('written', OUT, [(r['spec']['name'], r['frames']) for r in res])
