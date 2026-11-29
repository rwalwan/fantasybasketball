"""Summarize tools/waiver_backtest.mjs output (Nov 29): per model, how well its waiver ranking matched what the real
engine gained on real games. Usage: python3 tools/waiver_backtest_report.py out_2021.json out_2022.json ...

Per (season, week, roster) case: rank correlation (Spearman) of the model's scores with the truth, the truth of its top
pick and of its top 3, and its top pick's shortfall vs the best possible pick. Means with 95% intervals from 4,000
bootstrap resamples of season-weeks (a week's four rosters share the free agents). Paired differences vs the live model
(line_1_0) and vs plain lock-in value. Also: within each case, the truth regressed on the candidates' traits (average,
spread, games, play rate), to see what actually drove real gains.
"""
import json
import sys

import numpy as np

rows = [r for f in sys.argv[1:] for r in json.load(open(f))]
models = list(rows[0]["scores"])


def ranks(x):
    x = np.asarray(x, float)
    o = np.argsort(x, kind="mergesort")
    r = np.empty(len(x))
    r[o] = np.arange(len(x))
    # average ties
    for v in np.unique(x):
        m = x == v
        if m.sum() > 1:
            r[m] = r[m].mean()
    return r


def spear(a, b):
    ra, rb = ranks(a), ranks(b)
    if ra.std() == 0 or rb.std() == 0:
        return 0.0
    return float(np.corrcoef(ra, rb)[0, 1])


per = {m: {"rho": [], "top1": [], "top3": [], "short": []} for m in models}
clusters = []
for r in rows:
    t = np.asarray(r["truth"])
    clusters.append(f'{r["season"]}-{r["week"]}')
    best = t.max()
    for m in models:
        s = np.asarray(r["scores"][m])
        o = np.argsort(-s, kind="mergesort")
        per[m]["rho"].append(spear(s, t))
        per[m]["top1"].append(t[o[0]])
        per[m]["top3"].append(t[o[:3]].mean())
        per[m]["short"].append(best - t[o[0]])
clusters = np.asarray(clusters)
uc = np.unique(clusters)
idx = {c: np.where(clusters == c)[0] for c in uc}
rng = np.random.default_rng(1)
B = [np.concatenate([idx[c] for c in rng.choice(uc, len(uc))]) for _ in range(4000)]


def ci(x):
    x = np.asarray(x, float)
    bs = [x[b].mean() for b in B]
    return round(float(x.mean()), 3), [round(float(np.percentile(bs, 2.5)), 3), round(float(np.percentile(bs, 97.5)), 3)]


avg_truth = ci([np.mean(r["truth"]) for r in rows])
print(f"{len(rows)} cases, {len(uc)} season-weeks, seasons {sorted(set(r['season'] for r in rows))}")
print(f"average candidate's truth (random pick): {avg_truth}; best possible pick: {ci([max(r['truth']) for r in rows])}")
out = {"cases": len(rows), "season_weeks": len(uc), "random_pick": avg_truth, "models": {}}
for m in models:
    d = {k: ci(v) for k, v in per[m].items()}
    d["top1_vs_live"] = ci(np.asarray(per[m]["top1"]) - np.asarray(per["line_1_0"]["top1"]))
    d["top3_vs_live"] = ci(np.asarray(per[m]["top3"]) - np.asarray(per["line_1_0"]["top3"]))
    d["rho_vs_live"] = ci(np.asarray(per[m]["rho"]) - np.asarray(per["line_1_0"]["rho"]))
    d["rho_vs_plain"] = ci(np.asarray(per[m]["rho"]) - np.asarray(per["plain"]["rho"]))
    out["models"][m] = d
    print(f"{m:16s} rho {d['rho']}  top1 {d['top1']}  top3 {d['top3']}  | vs live: rho {d['rho_vs_live']} top1 {d['top1_vs_live']} top3 {d['top3_vs_live']}")

# what drove the truth: within-case standardized regression
X, Y, G = [], [], []
for r, c in zip(rows, clusters):
    t = np.asarray(r["truth"], float)
    f = np.asarray([[x["mu"], x["r"], x["g"], x["q"], (x["cv"] if x["cv"] is not None else x["r"])] for x in r["cand"]], float)
    X.append(f - f.mean(0))
    Y.append(t - t.mean())
    G += [c] * len(t)
X, Y, G = np.vstack(X), np.concatenate(Y), np.asarray(G)
sd = X.std(0)
Xs = X / sd
names = ["average", "spread_shrunk", "games_per_week", "play_rate", "spread_raw"]
beta = np.linalg.lstsq(Xs, Y, rcond=None)[0]
gidx = {c: np.where(G == c)[0] for c in uc}
bb = []
for b in range(1000):
    pick = np.concatenate([gidx[c] for c in rng.choice(uc, len(uc))])
    bb.append(np.linalg.lstsq(Xs[pick], Y[pick], rcond=None)[0])
bb = np.asarray(bb)
out["drivers_per_sd"] = {n: [round(float(beta[i]), 3), [round(float(np.percentile(bb[:, i], 2.5)), 3), round(float(np.percentile(bb[:, i], 97.5)), 3)]] for i, n in enumerate(names)}
print("truth (pts/week) per 1 SD of each trait, within week, all traits together:", out["drivers_per_sd"])
json.dump(out, open(sys.argv[1].rsplit("/", 1)[0] + "/report.json" if "/" in sys.argv[1] else "report.json", "w"), indent=1)
