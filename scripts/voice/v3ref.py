# Voice unifier v3 - Python REFERENCE implementation (port target for src/voice/unify.ts + turns.ts).
# Numbers only; no audio, no text. Pure functions; embeddings are supplied by the caller.
# Utterance dict: seg (part index), i (index in part), g (global start s), end (span end s), lead (bool), lab (model label), n (normalised chars).
import collections
import numpy as np

P3 = dict(
    UNIT_MAX=16.0, MIN_EMB=1.5, CHUNK=8.0, LONG=6.0,
    ALPHA=0.75, NNK=3, TAU_MIN=0.20, TAU_MAX=0.80,
    MINSPK=14.0, SINGLE_REL=0.85, OVR_REL=0.19, OVR_MIN=3.0, WIN=90.0,
    AGREE=0.85, VPG=0.95,
    MIN_LONG=4, MIN_LONG_COVER=0.50, SEP_MIN=0.15, MNN_MIN=0.45, MAX_SPK_ABS=15,
)

def build_units(utts, P=P3):
    by = collections.defaultdict(list)
    for u in utts:
        by[u['seg']].append(u)
    units = []
    for seg in sorted(by):
        cur = None
        for u in sorted(by[seg], key=lambda x: x['i']):
            if u['lead']:
                continue
            if cur is not None and cur['lab'] == u['lab'] and u['end'] - cur['start'] <= P['UNIT_MAX']:
                cur['utts'].append(u); cur['end'] = u['end']; cur['n'] += u['n']
            else:
                if cur:
                    units.append(cur)
                cur = dict(seg=seg, lab=u['lab'], start=u['g'], end=u['end'], utts=[u], n=u['n'])
        if cur:
            units.append(cur)
    for k, x in enumerate(units):
        x['id'] = k
        d = x['end'] - x['start']; m = 0.5 if d >= 3 else 0.2
        a, b = x['start'] + m, x['end'] - m; x['win'] = (a, b)
        if b - a < P['MIN_EMB']:
            x['chunk'] = None
        else:
            ln = min(P['CHUNK'], b - a); c = (a + b) / 2
            x['chunk'] = (round(c - ln / 2, 2), round(c + ln / 2, 2))
    return units

def ahc(V, tau):
    """Average-linkage AHC, cosine distance, merge while min distance < tau; ties -> lowest row-major index of the upper triangle."""
    n = len(V); D = 1 - V @ V.T; np.fill_diagonal(D, np.inf); size = np.ones(n); alive = np.ones(n, bool); mem = {i: [i] for i in range(n)}
    while alive.sum() > 1:
        M = np.where(alive[:, None] & alive[None, :], D, np.inf); M[np.tril_indices(n)] = np.inf
        k = int(np.argmin(M)); a, b = divmod(k, n)
        if not M[a, b] < tau:
            break
        na, nb = size[a], size[b]; new = (D[a] * na + D[b] * nb) / (na + nb); D[a, :] = new; D[:, a] = new; D[a, a] = np.inf
        alive[b] = False; D[b, :] = np.inf; D[:, b] = np.inf; size[a] = na + nb; mem[a] += mem.pop(b)
    lab = np.zeros(n, int)
    for c, (k, m) in enumerate(sorted(mem.items(), key=lambda kv: min(kv[1]))):
        for i in m:
            lab[i] = c
    return lab

def hung_share(c):
    from scipy.optimize import linear_sum_assignment
    rows = sorted({a for a, _ in c}); cols = sorted({b for _, b in c})
    M = np.zeros((len(rows), len(cols)))
    for (a, b), v in c.items():
        M[rows.index(a), cols.index(b)] = v
    r, k = linear_sum_assignment(-M)
    return M[r, k].sum() / max(1e-9, M.sum())

def unify(utts, units, emb, P=P3):
    """emb: {unit id: L2-normalised vector} for units with a chunk.
    Returns dict(status='applied'|'kept-model'|'skipped', reason, labels={(seg,i): label}|None, stats)."""
    st = {}
    def done(status, reason=None, labels=None):
        return dict(status=status, reason=reason, labels=labels, stats=st)
    def clen(u):
        return u['chunk'][1] - u['chunk'][0]
    L = [u for u in units if u['id'] in emb and clen(u) >= P['LONG'] - 1e-6]
    nonlead = sum(u['n'] for u in utts if not u['lead'])
    st.update(units=len(units), long=len(L))
    if len(L) < P['MIN_LONG']:
        return done('skipped', 'few-long')
    if sum(u['n'] for u in L) < P['MIN_LONG_COVER'] * nonlead:
        return done('skipped', 'coverage')
    E = np.stack([emb[u['id']] for u in L]); w = np.array([clen(u) for u in L])
    S = E @ E.T; S2 = S.copy(); np.fill_diagonal(S2, -9); k = min(P['NNK'], len(L) - 1)
    mnn = float(np.median(np.sort(S2, axis=1)[:, -k:].mean(1))); st['mnn'] = round(mnn, 4)
    if mnn < P['MNN_MIN']:
        return done('skipped', 'not-separable')
    tau = float(np.clip(1 - P['ALPHA'] * mnn, P['TAU_MIN'], P['TAU_MAX'])); st['tau'] = round(tau, 4)
    single_sim = P['SINGLE_REL'] * mnn; ovr = P['OVR_REL'] * mnn
    c = ahc(E, tau); K = int(c.max()) + 1; sec = np.array([w[c == q].sum() for q in range(K)])
    def cen(idx):
        v = E[idx].sum(0); return v / np.linalg.norm(v)
    big = [q for q in range(K) if sec[q] >= P['MINSPK']] or [int(np.argmax(sec))]
    C = {q: cen(np.where(c == q)[0]) for q in big}
    spk = {}  # unit id -> speaker key: (0, q) big cluster q, (1, q) small cluster kept separate
    for q in range(K):
        idx = np.where(c == q)[0]
        if q in big:
            tgt = (0, q)
        else:
            v = cen(idx); sims = {b: float(v @ C[b]) for b in big}; b = max(sorted(sims), key=lambda x: sims[x])
            tgt = (0, b) if sims[b] >= single_sim else (1, q)
        for j in idx:
            spk[L[j]['id']] = tgt
    allsp = sorted(set(spk.values()))
    Cs = {s: cen(np.array([j for j in range(len(L)) if spk[L[j]['id']] == s])) for s in allsp}
    lab_long = [spk[u['id']] for u in L]; cnt = collections.Counter(lab_long); multi = [s for s in allsp if cnt[s] >= 2]
    arr = np.array([allsp.index(s) for s in lab_long])
    if len(multi) >= 2:
        wi = np.mean([S[np.ix_(arr == allsp.index(s), arr == allsp.index(s))][np.triu_indices(cnt[s], 1)].mean() for s in multi])
        be = np.mean([S[np.ix_(arr == allsp.index(a), arr == allsp.index(b))].mean() for x, a in enumerate(multi) for b in multi[x + 1:]])
        st['sep'] = round(float(wi - be), 4)
        if wi - be < P['SEP_MIN']:
            return done('skipped', 'low-separation')
    byg = collections.defaultdict(list); segall = collections.defaultdict(collections.Counter)
    for u in L:
        byg[(u['seg'], u['lab'])].append((u['start'], u['n'], spk[u['id']])); segall[u['seg']][spk[u['id']]] += u['n']
    def top(cc):
        return sorted(cc.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    def prior(seg, labl, t):
        cc = collections.Counter()
        for s, n, sp in byg.get((seg, labl), []):
            if abs(s - t) <= P['WIN']:
                cc[sp] += n
        if not cc:
            for s, n, sp in byg.get((seg, labl), []):
                cc[sp] += n
        return top(cc) if cc else None
    def fallback_seg(seg):
        return top(segall[seg]) if segall.get(seg) else allsp[0]
    lab = {}
    for u in units:
        if u['id'] in spk:
            s = spk[u['id']]
        else:
            p = prior(u['seg'], u['lab'], u['start']); s = p
            if u['id'] in emb and clen(u) >= P['OVR_MIN']:
                v = emb[u['id']]; sims = {x: float(v @ Cs[x]) for x in allsp}; b = max(allsp, key=lambda x: sims[x])
                if p is None or sims[b] - sims[p] >= ovr:
                    s = b
            if s is None:
                s = fallback_seg(u['seg'])
        for x in u['utts']:
            lab[(x['seg'], x['i'])] = s
    for x in utts:
        if x['lead']:
            p = prior(x['seg'], x['lab'], x['g']); lab[(x['seg'], x['i'])] = p if p is not None else fallback_seg(x['seg'])
    maxlab = max([len({x['lab'] for x in utts if x['seg'] == sg}) for sg in {x['seg'] for x in utts}] or [1])
    nsp = len(set(lab.values())); st['speakers'] = nsp
    if nsp > max(P['MAX_SPK_ABS'], 2 * maxlab):
        return done('skipped', 'too-many-speakers')
    cA = collections.Counter(); byv = collections.defaultdict(collections.Counter)
    for x in utts:
        if x['lead']:
            continue
        v = str(lab[(x['seg'], x['i'])]); cA[(x['lab'], v)] += x['n']; byv[v][x['lab']] += x['n']
    agree = hung_share(cA); vp = sum(max(cc.values()) for cc in byv.values()) / max(1, sum(sum(cc.values()) for cc in byv.values()))
    st['agree'] = round(float(agree), 4); st['vp'] = round(float(vp), 4)
    if agree >= P['AGREE'] and vp >= P['VPG']:
        return done('kept-model', 'consistent')
    order = sorted(utts, key=lambda x: (x['g'], x['seg'], x['i'])); remap = {}
    for x in order:
        v = lab[(x['seg'], x['i'])]
        if v not in remap:
            remap[v] = len(remap) + 1
    return done('applied', None, {key: 'V%d' % remap[v] for key, v in lab.items()})
