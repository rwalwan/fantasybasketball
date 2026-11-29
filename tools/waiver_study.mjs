// Waiver study (Nov 29): is a boom-or-bust pickup worth more to a Lock-In roster than a steady one with the same or a
// higher average? Ryan: "I would value waiver adds with higher boom value per game than ones that are consistent for
// many games at like amounts that I don't want to lock". In Lock-In each slot keeps ONE game, so on a deep roster a
// steady 28 rarely ends up being the game a slot keeps; a 28-average player who sometimes scores 55 does.
//
// Truth here = the real engine (WeekPlan, followed to the letter, tools/week_sim.mjs runEngine) playing simulated weeks
// with the candidate added and the roster's least valuable player dropped, minus the same weeks without the add (the
// roster's games are the same draws in both arms). Each candidate is a synthetic free agent: average mu, spread
// multiplier s on his tier's outcome range (volQ: 0.6 = steady, 1.5 = boom), and 3 or 4 games a week.
// Then it compares how the Valuer (waiver ranking, rest-of-season part) scores the same candidates, with and without
// the lock line (Valuer floor), so a rule change can be checked against the engine's own week play.
//
// Usage: node tools/waiver_study.mjs [weeks=150] [seed=1] [plan_debug.json] [value_debug.json]
import fs from "node:fs";
import { tierQ, volQ, maxAssign, fits } from "../site/engine.js";
import { runEngine, loadQ, rng32, defaultLeague } from "./week_sim.mjs";

const weeks = Number(process.argv[2] || 150), seed = Number(process.argv[3] || 1);
const QS = loadQ();
// the roster: the live plan's players with their per-game baselines (value_debug.json) when given, else the review copy
const league = (() => {
  if (!process.argv[4]) return defaultLeague();
  const p = JSON.parse(fs.readFileSync(process.argv[4]));
  const vd = process.argv[5] ? JSON.parse(fs.readFileSync(process.argv[5])) : null;
  const base = Object.fromEntries((vd?.rostered || []).map(r => [r.name, r.base]));
  return { slots: p.slots.map(s => s.slot),
           roster: p.grid.map((g, i) => ({ pid: "P" + i, name: g.name, pos: g.pos.split("/"), mu: base[g.name] ?? p.values?.[g.name] })).filter(x => x.mu > 0) };
})();
const PATTERNS = { 3: [[0, 2, 4], [0, 2, 5], [0, 3, 5], [1, 3, 5], [1, 3, 6], [0, 2, 6], [1, 4, 6], [2, 4, 6]], 4: [[0, 2, 4, 6]] };
const gamesOf = (rnd, r) => {
  const n = r.n ?? (rnd() < 0.5 ? 3 : 4), pat = PATTERNS[n][Math.floor(rnd() * PATTERNS[n].length)];
  return pat.map(d => ({ d, x: Math.round(r.mu * r.Q[Math.floor(rnd() * r.Q.length)] * 10) / 10 }));
};
const withQ = r => ({ ...r, Q: volQ(tierQ(QS.tiers, r.mu, QS.quantiles), r.s || 1) });
const roster = league.roster.map(withQ);
const drop = [...roster].sort((a, b) => a.mu - b.mu)[0];
const POS = ["SF", "PF"];                                    // every candidate is a forward (fits SF, PF, F, UTIL)
const cands = [];
for (const mu of [24, 28, 32]) for (const s of [0.6, 1, 1.5]) for (const n of [3, 4]) cands.push(withQ({ pid: `C${mu}_${s}_${n}`, name: `mu ${mu} spread ${s} ${n} games`, pos: POS, mu, s, n }));

// ---- truth: the engine's simulated weeks ----
const rnd = rng32(seed), diffs = Object.fromEntries(cands.map(c => [c.pid, []])), t0 = Date.now();
for (let k = 0; k < weeks; k++) {
  const wk = roster.map((r, i) => ({ ...r, team: "T" + i, games: gamesOf(rnd, r) }));
  const base = runEngine(wk, QS, league.slots).total;
  const kept = wk.filter(p => p.pid !== drop.pid);
  for (const c of cands) {
    const cw = { ...c, team: "TC", games: gamesOf(rnd, c) };
    diffs[c.pid].push(runEngine([...kept, cw], QS, league.slots).total - base);
  }
}
const stat = xs => { const n = xs.length, m = xs.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1)); return { m, se: sd / Math.sqrt(n) }; };

// ---- the Valuer's view of the same week (one week: each player's lock-in value of his games, best fill of the slots,
// 0.1 x the top three bench values). A lock line L: the slot falls back to L if he never beats it, so only his games
// above L add value (L = 0 is the Valuer before Nov 29)
const Wl = (Q, games, L) => {                                  // optimal stopping with a fallback L after the last game
  let w = L;
  for (let j = games.length - 1; j >= 0; j--) { const g = games[j]; let e = 0; for (const r of g.Q) e += Math.max(g.mu * r, w); w = e / g.Q.length; }
  return w;
};
const W = (p, n, L) => Wl(QS.quantiles, Array.from({ length: n }, () => ({ mu: p.mu, Q: p.Q })), L) - L;
const teamV = (ps, L) => {
  const v = ps.map(p => (p.n ? W(p, p.n, L) : 0.5 * (W(p, 3, L) + W(p, 4, L))));
  const m = league.slots.map(s => ps.map((p, j) => (fits(s, p.pos) ? v[j] : null)));
  let t = 0; const used = new Set();
  maxAssign(m).forEach((c, r) => { if (c >= 0 && m[r][c] != null) { t += m[r][c]; used.add(c); } });
  const bench = v.filter((_, j) => !used.has(j)).sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
  return t + 0.1 * bench;
};
const kept = roster.filter(p => p.pid !== drop.pid);
// candidate lock lines: a share of the roster's own per-game averages (the median starter's)
const mus = roster.map(p => p.mu).sort((a, b) => b - a), med = mus[Math.floor(league.slots.length / 2)], tenth = mus[league.slots.length - 1];
const LINES = { old: 0, tenth_mu: tenth, med_mu_0_8: 0.8 * med, med_mu: med, med_mu_1_2: 1.2 * med };
const rows = cands.map(c => {
  const t = stat(diffs[c.pid]);
  const r = { cand: c.name, truth: +t.m.toFixed(2), ci95: [+(t.m - 1.96 * t.se).toFixed(2), +(t.m + 1.96 * t.se).toFixed(2)] };
  for (const [k, L] of Object.entries(LINES)) r[k] = +(teamV([...kept, c], L) - teamV(roster, L)).toFixed(2);
  return r;
});
const rank = xs => { const o = xs.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), r = new Array(xs.length); o.forEach(([, i], k) => (r[i] = k)); return r; };
const spear = (a, b) => { const ra = rank(a), rb = rank(b), n = a.length; return 1 - 6 * ra.reduce((s, x, i) => s + (x - rb[i]) ** 2, 0) / (n * (n * n - 1)); };
const tr = rows.map(r => r.truth), summary = {};
for (const k of Object.keys(LINES)) {
  // of the candidate pairs the engine separates clearly (95% intervals don't overlap), how many this ranking orders right
  let pairs = 0, ok = 0;
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const a = rows[i], b = rows[j]; if (a.ci95[0] <= b.ci95[1] && b.ci95[0] <= a.ci95[1]) continue;
    pairs++; if (Math.sign(a[k] - b[k]) === Math.sign(a.truth - b.truth)) ok++;
  }
  summary[k] = { line: +LINES[k].toFixed(1), spearman: +spear(tr, rows.map(r => r[k])).toFixed(3), clear_pairs_right: `${ok}/${pairs}` };
}
console.log(JSON.stringify({ weeks, seed, secs: Math.round((Date.now() - t0) / 1000), roster: roster.map(p => `${p.name} ${p.mu}`), dropped: drop.name, summary, rows }, null, 1));
