// Waiver backtest on REAL games (Nov 29): which way of valuing a waiver add picks the players who actually add the most
// locked points? Ryan asked for the waiver change (value above the lock line, commit e634da3) to be checked against
// real data, not only simulated weeks (tools/waiver_study.mjs), and for the best model to win.
//
// For each past season (2021-25 box scores scored the "we back" way; research/waiver_backtest_data.py writes them):
//   - a 12-team league drafted after week 2 (snake, 15 per team) on last season's average blended with the first two
//     weeks; four of those teams (draft slots 1, 4, 8, 12) are "our" roster. Every week from week 4 on, the 30 best
//     undrafted players by average so far who are still playing are the free agents (breakouts, role changes, players
//     with no history). Our roster's lowest-average player (as of that week) is the drop.
//   - TRUTH: the real engine (site/engine.js via tools/week_sim.mjs runEngine: lineups, lock/pass calls, streaming)
//     plays the next 4 real weeks with the REAL scores, once with our roster and once per free agent swapped in.
//     Truth = locked points per week gained by the swap. Nothing about those 4 weeks is known to the models.
//   - MODELS score each free agent from what was known that Monday: averages, spreads (shrunk like app/volatility.py),
//     each team's real schedule (games per week), each player's play rate so far.
//   - Metrics per (season, week, roster): rank correlation between a model's scores and the truth; the truth of its
//     top pick and of its top 3; how far its top pick is from the best possible pick. Averaged with 95% intervals
//     (bootstrap over season-weeks: the four rosters of a week share the free agents).
// Simplifications (the same for every model): positionless slots (10 UTIL), the engine knows which days each player
// plays (not his scores), averages aren't updated inside the 4 weeks. Seasons 2024-25 (Sleeper's feed) have no team
// field, so their schedules are the players' own game days (a little hindsight on who plays, the same for every model).
//
// Usage: node tools/waiver_backtest.mjs <season_json> [rosters=4] [startWeek=4] [step=1] > out.json
import fs from "node:fs";
import { tierQ, volQ, maxAssign, fits, contStats } from "../site/engine.js";
import { runEngine, runHold, loadQ, rng32 } from "./week_sim.mjs";

const [, , file, nRost = "4", w0 = "4", step = "1"] = process.argv;
const S = JSON.parse(fs.readFileSync(file)), QS = loadQ();
const prevFile = file.replace(/season_(\d+)/, (_, y) => `season_${+y - 1}`);
const P = fs.existsSync(prevFile) ? JSON.parse(fs.readFileSync(prevFile)) : null;
const SLOTS = Array(10).fill("UTIL"), ROSTER = 15, TEAMS = 12, NCAND = 30, HORIZON = 4;
const VOL = JSON.parse(fs.readFileSync(new URL("../app/data/volatility_model.json", import.meta.url)));
const TIER_SD = QS.tiers.map(t => { const q = t.quantiles, m = q.reduce((a, b) => a + b, 0) / q.length; return [t.max ?? Infinity, Math.sqrt(q.reduce((a, b) => a + (b - m) ** 2, 0) / q.length)]; });
const tierSd = mu => TIER_SD.find(([mx]) => mu <= mx)[1];
const ratio = fps => { const m = fps.reduce((a, b) => a + b, 0) / fps.length; if (m <= 0) return null; const r = fps.map(x => x / m), rm = r.reduce((a, b) => a + b, 0) / r.length; return Math.sqrt(r.reduce((a, b) => a + (b - rm) ** 2, 0) / r.length) / tierSd(m); };
const day = (d, k) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

// calendar weeks (Monday start) from the first game
const allDates = [...new Set(Object.values(S.players).flatMap(g => g.map(x => x[0])))].sort();
const first = allDates[0], last = allDates.at(-1);
const mon0 = (() => { const x = new Date(first + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); })();
const weekStart = k => day(mon0, 7 * k);
const prevMean = pid => { const g = P?.players?.[pid]; return g && g.length >= 20 ? mean(g.map(x => x[1])) : null; };
const prevRatio = pid => { const g = P?.players?.[pid]?.filter(x => x[2] >= 10).map(x => x[1]); return g && g.length >= 20 && mean(g) >= 10 ? ratio(g) : null; };
// a team's schedule: the dates its games were played (parquet seasons); else the player's own game days
const teamOf = (pid, date) => { const t = S.pteam?.[pid]; if (!t) return null; let cur = t[0][1]; for (const [d, tm] of t) { if (d >= date) break; cur = tm; } return cur; };
const schedOf = (pid, from, to, date) => {
  const tm = teamOf(pid, date);
  if (tm && S.teamDates[tm]) return S.teamDates[tm].filter(d => d >= from && d < to);
  return S.players[pid].map(x => x[0]).filter(d => d >= from && d < to);
};

// what was known on Monday `date`
function known(pid, date) {
  const g = S.players[pid].filter(x => x[0] < date);
  if (!g.length) return null;
  const pm = prevMean(pid), n = g.length;
  if (n < (pm != null ? 5 : 8)) return null;
  if (!S.players[pid].some(x => x[0] < date && x[0] >= day(date, -14))) return null;          // still playing
  const cur = mean(g.map(x => x[1])), mu = pm != null ? (n * cur + 10 * pm) / (n + 10) : cur;
  // spread: app/volatility.py's rule (last season's ratio shrunk toward typical, then this season's, k = 120 games)
  const rp = prevRatio(pid), prior = rp != null ? VOL.m_typical + VOL.a_prev * (rp - VOL.m_typical) : VOL.m_typical;
  const g10 = g.filter(x => x[2] >= 10).map(x => x[1]), rc = g10.length >= 5 ? ratio(g10) : null;
  const r = Math.min(VOL.clip[1], Math.max(VOL.clip[0], rc != null ? prior + (rc - prior) * g10.length / (g10.length + VOL.k_games) : prior));
  // play rate so far: games played / his team's games while he was on the roster (from his first game)
  const tg = schedOf(pid, g[0][0], date, date).length || n;
  const q = Math.min(1, n / tg);
  // empirical spread, unshrunk (for the "raw boom" model)
  return { pid, mu, r, q, n, Q: volQ(tierQ(QS.tiers, mu, QS.quantiles), r), Qraw: rc != null ? volQ(tierQ(QS.tiers, mu, QS.quantiles), Math.min(2, Math.max(0.4, rc))) : null,
           recent: mean(g.slice(-10).map(x => x[1])), cv: rc, games: g };
}

// ---- model scores ----
const wkGames = (p, k, date) => schedOf(p.pid, weekStart(k), weekStart(k + 1), date).length;
const wVal = (p, n, L, Q) => { if (!n) return 0; const games = Array.from({ length: n }, () => ({ mu: p.mu, q: p.q, Q: Q || p.Q })); return L ? contStats(QS.quantiles, games, L).W[0] - L : contStats(QS.quantiles, games).W[0]; };
const teamV = (ps, k0, date, L, useRaw = false) => {
  let tot = 0;
  for (let k = k0; k < k0 + HORIZON; k++) {
    const v = ps.map(p => wVal(p, wkGames(p, k, date), L, useRaw ? (p.Qraw || p.Q) : null));
    const m = SLOTS.map(() => v);
    let t = 0; const used = new Set();
    maxAssign(m).forEach((c, r) => { if (c >= 0) { t += v[c]; used.add(c); } });
    tot += t + 0.1 * v.filter((_, j) => !used.has(j)).sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
  }
  return tot / HORIZON;
};
// simulated marginal value (the "smartest" candidate): draw his and the roster's next 4 weeks from what's known
// (schedule, play rate, average x his outcome range), let every player run his own stopping rule and keep the best ten
// (week_sim runHold), with and without him, same draws. Captures depth: a game only counts if it beats the roster's own.
const SIMS = 60;
const simWeeks = (ps, k0, date, seed) => {
  const rnd = rng32(seed), out = [];
  for (let s = 0; s < SIMS; s++) for (let k = k0; k < k0 + HORIZON; k++) {
    const ws = weekStart(k);
    out.push(ps.map(p => ({ ...p, pos: ["PG"], games: schedOf(p.pid, ws, weekStart(k + 1), date)
      .map(d => ({ d: Math.round((new Date(d) - new Date(ws)) / 864e5), x: rnd() < p.q ? p.mu * p.Q[Math.floor(rnd() * p.Q.length)] : null, u: rnd() }))
      .filter(g => g.x != null) })));
  }
  return out;
};
const simValue = (kept, drop, c, k0, date) => {
  // common random numbers: the roster's draws are the same in both arms (seeded by week); his own from his id
  const base = simWeeks([...kept, drop], k0, date, 7 + k0), withC = simWeeks([c], k0, date, 1000 + k0 + c.pid.length * 31 + c.mu * 10 | 0);
  let tot = 0;
  base.forEach((w, i) => { const keptW = w.slice(0, kept.length); tot += runHold([...keptW, withC[i][0]], QS, SLOTS) - runHold(w, QS, SLOTS); });
  return tot / base.length;
};
const MODELS = {
  sim_hold: (c, ctx) => simValue(ctx.kept, ctx.drop, c, ctx.k, ctx.date),
  mean: (c, ctx) => c.mu,                                                   // FP/G only
  recent10: (c, ctx) => c.recent,                                           // last 10 games' average
  mean_x_games: (c, ctx) => c.mu * c.q * ctx.games(c),                      // average x expected games
  plain: (c, ctx) => ctx.tv(c, 0),                                          // lock-in value (Valuer before Nov 29)
  line_0_8: (c, ctx) => ctx.tv(c, 0.8 * ctx.line),
  line_0_9: (c, ctx) => ctx.tv(c, 0.9 * ctx.line),
  line_1_0: (c, ctx) => ctx.tv(c, ctx.line),                                // live since e634da3
  line_1_1: (c, ctx) => ctx.tv(c, 1.1 * ctx.line),
  line_1_2: (c, ctx) => ctx.tv(c, 1.2 * ctx.line),
  line_raw_spread: (c, ctx) => ctx.tv(c, ctx.line, true),                   // line, his own spread unshrunk
  boom_rate: (c, ctx) => c.games.filter(x => x[1] >= ctx.line).length / c.games.length * c.q * ctx.games(c), // share of his games >= line x games
};

// draft value: last season's average blended with the first two weeks (3+ games), or the first two weeks alone (5+)
const DRAFT = {};
for (const [pid, g] of Object.entries(S.players)) {
  const e = g.filter(x => x[0] < weekStart(2)), pm = prevMean(pid);
  if (pm != null) DRAFT[pid] = e.length ? (e.length * mean(e.map(x => x[1])) + 10 * pm) / (e.length + 10) : pm;
  else if (e.length >= 4) DRAFT[pid] = mean(e.map(x => x[1]));
}
const rows = [];
const nWeeks = Math.floor((new Date(last) - new Date(mon0)) / 864e5 / 7);
for (let k = +w0; k + HORIZON <= nWeeks; k += +step) {
  const date = weekStart(k);
  const pool = Object.keys(S.players).map(p => known(p, date)).filter(Boolean).sort((a, b) => b.mu - a.mu);
  if (pool.length < TEAMS * ROSTER + NCAND) continue;
  // rosters were drafted on what was known after week 2 (last season + the first two weeks), like a real league whose
  // rosters are mostly set early: by week k, breakouts and role changes sit on waivers, the way they do for Ryan
  const ranked = pool.filter(p => DRAFT[p.pid] != null).sort((a, b) => DRAFT[b.pid] - DRAFT[a.pid]);
  const teams = Array.from({ length: TEAMS }, () => []);
  ranked.slice(0, TEAMS * ROSTER).forEach((p, i) => { const rd = Math.floor(i / TEAMS), j = i % TEAMS; teams[rd % 2 ? TEAMS - 1 - j : j].push(p); });
  const taken = new Set(ranked.slice(0, TEAMS * ROSTER).map(p => p.pid));
  const fa = pool.filter(p => !taken.has(p.pid)).slice(0, NCAND);
  const realWeek = (p, kk) => ({ ...p, pos: ["PG"], team: "T" + p.pid, name: p.pid,
    games: S.players[p.pid].filter(x => x[0] >= weekStart(kk) && x[0] < weekStart(kk + 1)).map(x => ({ d: Math.round((new Date(x[0]) - new Date(weekStart(kk))) / 864e5), x: x[1] })) });
  for (const ti of [0, 3, 7, 11].slice(0, +nRost)) {
    const roster = teams[ti], drop = [...roster].sort((a, b) => a.mu - b.mu)[0], kept = roster.filter(p => p !== drop);
    const line = [...roster].sort((a, b) => b.mu - a.mu)[SLOTS.length - 1].mu;
    // truth
    const base = [], truth = Object.fromEntries(fa.map(c => [c.pid, 0]));
    for (let kk = k; kk < k + HORIZON; kk++) {
      const b = runEngine(roster.map(p => realWeek(p, kk)), QS, SLOTS).total;
      base.push(b);
      const keptW = kept.map(p => realWeek(p, kk));
      for (const c of fa) truth[c.pid] += (runEngine([...keptW, realWeek(c, kk)], QS, SLOTS).total - b) / HORIZON;
    }
    const memo = new Map();
    const ctx = { line, kept, drop, k, date, games: c => mean(Array.from({ length: HORIZON }, (_, i) => wkGames(c, k + i, date))),
      tv: (c, L, raw = false) => { const key = `${L}|${raw}`; if (!memo.has(key)) memo.set(key, teamV(roster, k, date, L, raw)); return teamV([...kept, c], k, date, L, raw) - memo.get(key); } };
    const scores = Object.fromEntries(Object.entries(MODELS).map(([n, f]) => [n, fa.map(c => f(c, ctx))]));
    rows.push({ season: S.season, week: k, date, roster: ti, line: +line.toFixed(1), drop: +drop.mu.toFixed(1), base: +mean(base).toFixed(1),
      truth: fa.map(c => +truth[c.pid].toFixed(2)), cand: fa.map(c => ({ mu: +c.mu.toFixed(1), r: +c.r.toFixed(2), cv: c.cv != null ? +c.cv.toFixed(2) : null, q: +c.q.toFixed(2), g: +ctx.games(c).toFixed(2) })),
      scores: Object.fromEntries(Object.entries(scores).map(([n, xs]) => [n, xs.map(x => +x.toFixed(3))])) });
    process.stderr.write(`${S.season} week ${k} roster ${ti}\n`);
  }
}
console.log(JSON.stringify(rows));
