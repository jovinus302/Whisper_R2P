# Generates SYNTHETIC golden cases for the TypeScript port of the voice unifier (tests/voice/golden/*.json).
# Random clustered unit vectors with fixed seeds, run through the Python reference (v3ref.py in this folder).
# No real audio, voices, names or text are involved.
# usage (needs numpy + scipy):  python -I scripts/voice/make-synth-golden.py [--report]
import collections
import json
import os
import sys

import numpy as np

H = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, H)
import v3ref  # noqa: E402

OUT = os.path.join(H, '..', '..', 'tests', 'voice', 'golden')
DIM = 192


def unit(v):
    return v / np.linalg.norm(v)


def make(seed, nspk=5, nseg=2, turns=45, model='flip', flip=0.05, sigma=(0.55, 0.9, 1.3), mix=(0.2, 0.25),
         lead=0.04, miss=0.03, spk_w=None, maxlab=None, long_only=False, frag=None):
    """model: 'consistent' (one label per speaker), 'flip' (per-segment permutation + random flips),
    'merge' (the model gives two speakers one label), 'hard' (permutation, merges and many flips)."""
    rng = np.random.default_rng(seed)
    common = unit(rng.standard_normal(DIM))
    cen = [unit(0.6 * common + 0.8 * unit(rng.standard_normal(DIM))) for _ in range(nspk)]
    alt = None
    if frag:  # (speaker, probability, shift): a minor mode of one speaker's voice
        alt = unit(cen[frag[0]] + frag[2] * unit(rng.standard_normal(DIM)))
    w = np.array(spk_w if spk_w is not None else [1.0] * nspk, float)
    w = w / w.sum()
    utts = []
    truth = {}
    for seg in range(nseg):
        t = 0.0
        perm = list(rng.permutation(nspk)) if model != 'consistent' else list(range(nspk))
        if model in ('merge', 'hard'):
            a, b = rng.choice(nspk, 2, replace=False)
            perm[b] = perm[a]
        labels = maxlab or nspk
        for i in range(turns):
            s = int(rng.choice(nspk, p=w))
            r = rng.random()
            if long_only:
                d = rng.uniform(7, 15)
            elif r < mix[0]:
                d = rng.uniform(0.8, 2.5)
            elif r < mix[0] + mix[1]:
                d = rng.uniform(3, 6)
            else:
                d = rng.uniform(7, 15)
            lab = perm[s] % labels
            if model in ('flip', 'hard') and rng.random() < (flip if model == 'flip' else 3 * flip):
                lab = int(rng.integers(labels))
            utts.append(dict(seg=seg, i=i, g=round(t, 2), end=round(t + d, 2), lead=bool(rng.random() < lead and i > 0 and i < turns - 1),
                             lab='L%d' % lab, n=int(round(d * 6.5))))
            truth[(seg, i)] = s
            t += d + rng.uniform(0, 0.4)
    units = v3ref.build_units(utts)
    emb = {}
    for u in units:
        if u['chunk'] is None or rng.random() < miss:
            continue
        cnt = collections.Counter(truth[(x['seg'], x['i'])] for x in u['utts'])
        s = cnt.most_common(1)[0][0]
        ln = u['chunk'][1] - u['chunk'][0]
        sg = sigma[0] if ln >= 6 else sigma[1] if ln >= 3 else sigma[2]
        base = alt if (alt is not None and s == frag[0] and rng.random() < frag[1]) else cen[s]
        emb[u['id']] = unit(base + sg * rng.standard_normal(DIM) / np.sqrt(DIM))
    return utts, units, emb


def patched():
    """The reference with path counters (small cluster joins / stays separate, short-unit override)."""
    src = open(os.path.join(H, 'v3ref.py'), encoding='utf-8').read()
    for a, b in [("tgt = (0, b) if sims[b] >= single_sim else (1, q)",
                  "tgt = (0, b) if sims[b] >= single_sim else (1, q); CNT['join' if sims[b] >= single_sim else 'separate'] += 1"),
                 ("                    s = b\n", "                    s = b; CNT['override'] += 1\n")]:
        assert a in src
        src = src.replace(a, b)
    ns = {'CNT': collections.Counter()}
    exec(compile(src, 'v3ref-counted', 'exec'), ns)
    return ns


# (name, generator args, parameter override, wanted (status, reason), first seed, minimum path counts); the first seed at
# or above `seed` that reaches the wanted outcome and counts is stored, so each case documents the path it covers.
CASES = [
    ('applied-hard', dict(nspk=6, nseg=2, model='hard'), {}, ('applied', None), 11, {}),
    ('applied-three-segments', dict(nspk=5, nseg=3, model='flip', flip=0.12), {}, ('applied', None), 21, {}),
    ('applied-merged-label', dict(nspk=5, nseg=2, model='merge'), {}, ('applied', None), 31, {}),
    ('kept-model-consistent', dict(nspk=4, nseg=2, model='consistent', flip=0.0), {}, ('kept-model', 'consistent'), 41, {}),
    ('skipped-few-long', dict(nspk=3, nseg=1, turns=9, mix=(0.45, 0.45)), {}, ('skipped', 'few-long'), 51, {}),
    ('skipped-coverage', dict(nspk=4, nseg=2, turns=40, mix=(0.55, 0.38)), {}, ('skipped', 'coverage'), 61, {}),
    ('skipped-not-separable', dict(nspk=5, nseg=2, model='hard', sigma=(2.2, 2.4, 2.6)), {}, ('skipped', 'not-separable'), 71, {}),
    ('skipped-low-separation', dict(nspk=5, nseg=2, model='hard'), dict(SEP_MIN=0.6), ('skipped', 'low-separation'), 81, {}),
    ('skipped-too-many-speakers', dict(nspk=20, nseg=2, turns=70, model='hard', maxlab=3, long_only=True, sigma=(0.4, 0.8, 1.2)),
     {}, ('skipped', 'too-many-speakers'), 91, {}),
    ('small-cluster-genuine', dict(nspk=4, nseg=2, model='flip', spk_w=[1, 1, 1, 0.07]), {}, ('applied', None), 101, {'separate': 1}),
    ('small-cluster-joins', dict(nspk=4, nseg=2, model='flip', frag=(0, 0.12, 0.9)), {}, ('applied', None), 151, {'join': 1}),
    ('single-segment', dict(nspk=3, nseg=1, turns=60, model='hard'), {}, ('applied', None), 111, {'override': 1}),
    ('short-heavy', dict(nspk=5, nseg=2, turns=70, model='flip', flip=0.1, mix=(0.35, 0.3)), {}, ('applied', None), 121, {}),
    ('missing-embeddings', dict(nspk=5, nseg=2, model='hard', miss=0.25), {}, ('applied', None), 131, {}),
    ('lead-heavy', dict(nspk=4, nseg=2, model='flip', lead=0.2), {}, ('applied', None), 141, {}),
]

trace_lines = set()


def tracer(frame, event, arg):
    if frame.f_code.co_filename.endswith('v3ref.py'):
        if event == 'line':
            trace_lines.add(frame.f_lineno)
        return tracer
    return None


def main():
    os.makedirs(OUT, exist_ok=True)
    report = '--report' in sys.argv
    for name, kw, over, want, seed, need in CASES:
        P = dict(v3ref.P3)
        P.update(over)
        for sd in range(seed, seed + 400):
            sys.settrace(tracer)
            utts, units, emb = make(sd, **kw)
            r = v3ref.unify(utts, units, emb, P)
            sys.settrace(None)
            pn = patched()
            pn['unify'](utts, pn['build_units'](utts), emb, P)
            cnt = pn['CNT']
            if (r['status'], r['reason']) == want and all(cnt[k] >= v for k, v in need.items()):
                break
        else:
            raise SystemExit('no seed reaches %s for %s' % (want, name))
        g = dict(
            name=name, seed=sd, params=P, utterances=utts,
            units=[dict(id=u['id'], seg=u['seg'], lab=u['lab'], start=u['start'], end=u['end'], chunk=u['chunk'],
                        utts=[x['i'] for x in u['utts']]) for u in units],
            embeddings={str(k): [round(float(t), 7) for t in v] for k, v in emb.items()},
            expected=dict(status=r['status'], reason=r['reason'], stats=r['stats'],
                          labels=None if r['labels'] is None else sorted([[k[0], k[1], v] for k, v in r['labels'].items()])))
        json.dump(g, open(os.path.join(OUT, name + '.json'), 'w'), separators=(',', ':'))
        if report:
            print('%-28s seed %3d %s %s %s' % (name, sd, r['status'], r['reason'], dict(cnt)))
    if report:
        src = open(os.path.join(H, 'v3ref.py'), encoding='utf-8').read().splitlines()
        import ast
        tree = ast.parse('\n'.join(src))
        stmts = sorted({n.lineno for n in ast.walk(tree) if isinstance(n, ast.stmt) and not isinstance(n, (ast.FunctionDef, ast.Import, ast.ImportFrom))})
        miss = [n for n in stmts if n not in trace_lines and n > 22]
        print('uncovered statements in v3ref.py:', [(n, src[n - 1].strip()[:70]) for n in miss])


main()
