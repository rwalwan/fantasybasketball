// Lock Desk engine (browser + Node). Same math as app/*.py: Lock-In optimal stopping, play
// probabilities, slot assignment, waivers. Pure functions over plain data — no fetching here.

export const ELIGIBLE = {
  PG: ["PG"], SG: ["SG"], G: ["PG", "SG"], SF: ["SF"], PF: ["PF"], F: ["SF", "PF"],
  C: ["C"], UTIL: ["PG", "SG", "SF", "PF", "C"],
};
export const fits = (slot, pos) => (ELIGIBLE[slot] || []).some(p => (pos || []).includes(p));

// ---------- scoring (Sleeper stores NBA scoring x10; verified 170/170 vs players_points) ----------
const BASE = ["pts", "tpm", "reb", "ast", "stl", "blk", "tf", "ff"];
export function fantasyPoints(st, sc) {
  const v = k => Number(st[k] || 0);
  let t = BASE.reduce((a, k) => a + v(k) * (sc[k] || 0), 0) - v("to") * Math.abs(sc.to || 0);
  const tens = ["pts", "reb", "ast", "stl", "blk"].filter(k => v(k) >= 10).length;
  if (tens >= 2) t += sc.dd || 0;
  if (tens >= 3) t += sc.td || 0;
  if (v("pts") >= 40) t += sc.bonus_pt_40p || 0;
  if (v("pts") >= 50) t += sc.bonus_pt_50p || 0;
  if (v("reb") >= 20) t += sc.bonus_reb_20p || 0;
  if (v("ast") >= 15) t += sc.bonus_ast_15p || 0;
  return Math.round(t * 10) / 100;   // /10, 2 decimals
}

// ---------- lock-in math ----------
// Q = quantiles of (single-game FP / season average), top-150 players 2021-24 (research/lockin.py)
export function expectedMax(Q, mu, floor) {
  if (mu <= 0) return floor;
  let s = 0;
  for (const q of Q) s += Math.max(mu * q, floor);
  return s / Q.length;
}
// W[j] = value of arriving at game j unlocked; lock after game j iff score >= W[j+1].
// Each game may carry its own spread curve (g.Q: the player's volatility tier); Q is the fallback.
export function contValues(Q, games, line = null) { return contStats(Q, games, line).W; }
// Same recursion plus the second moment of the score you end up with, so the spread of a slot's outcome
// comes from the actual stopping rule rather than a flat guess:
//   M2[j] = q * (E[X^2; X >= W[j+1]] + P(X < W[j+1]) * M2[j+1]) + (1-q) * M2[j+1];  sd = sqrt(M2 - W^2)
// line (optional, Nov 29): what the slot gets anyway if he never beats it (the waiver lock line, Valuer below), so the
// last game is kept only if it beats the line too. Without it the slot ends with his last game.
export function contStats(Q, games, line = null) {
  const n = games.length, W = new Array(n + 1).fill(line ?? 0), M2 = new Array(n + 1).fill((line ?? 0) ** 2);
  for (let j = n - 1; j >= 0; j--) {
    const g = games[j], qs = g.Q || Q, last = j === n - 1, floor = last && line == null ? -Infinity : W[j + 1];
    let e = 0, e2 = 0;
    for (const r of qs) { const x = g.mu * r; if (x >= floor) { e += x; e2 += x * x; } else { e += W[j + 1]; e2 += M2[j + 1]; } }
    e /= qs.length; e2 /= qs.length;
    W[j] = g.q * e + (1 - g.q) * W[j + 1];
    M2[j] = g.q * e2 + (1 - g.q) * M2[j + 1];
  }
  return { W, sd: W.map((w, j) => Math.sqrt(Math.max(0, M2[j] - w * w))) };
}
// If you pass on `score`: simulate the slot's remaining games (`games`, each {mu, q, Q}, played by the stopping rule:
// lock a game that beats what's left after it) and return how often the slot ends higher. Seeded, so the number
// doesn't flicker between refreshes.
export function passOdds(Q, games, score, seed = 1, n = 3000) {
  if (!games.length) return { pBeat: 0, n: 0 };
  const W = contStats(Q, games).W;
  let s = seed * 2654435761 >>> 0, beat = 0;
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (let i = 0; i < n; i++) {
    let fin = 0;
    for (let k = 0; k < games.length; k++) {
      const g = games[k], qs = g.Q || Q;
      if (rnd() >= g.q) continue;
      const x = g.mu * qs[Math.floor(rnd() * qs.length)];
      fin = x;
      if (k === games.length - 1 || x >= W[k + 1]) break;
    }
    if (fin > score) beat++;
  }
  return { pBeat: Math.round(1000 * beat / n) / 1000, n };
}
// volatility tier for a player whose typical game is `base` FP: bench guys swing far more than stars
// a player's own spread (app/volatility.py): R_p = 1 + r (R - 1), floored at 0, mean kept at 1
export function volQ(Q, r) {
  if (!r || r === 1) return Q;
  const v = Q.map(x => Math.max(0, 1 + r * (x - 1))), m = v.reduce((a, b) => a + b, 0) / v.length;
  return v.map(x => x / m);
}
export function tierQ(tiers, base, fallback) {
  if (!tiers?.length) return fallback;
  return (tiers.find(t => t.max == null || base <= t.max) || tiers.at(-1)).quantiles;
}
export const lockBar = (Q, after) => (after.length ? contValues(Q, after)[0] : 0);
export const range80 = (Q, mu) => [Math.round(mu * Q[10] * 10) / 10, Math.round(mu * Q[89] * 10) / 10];

// Nov 28 (injury watch, worker/src/injuries.js): escalate a Sleeper status with a fresher injury report, only toward
// "less likely to play" and only to Doubtful or Out (a report can be ahead of Sleeper's label; taking a player OFF a
// Sleeper label on its say-so would be the riskier mistake). Same rule as app/injuries.py escalate.
const INJ_RANK = { null: 0, "": 0, Available: 0, Probable: 1, "Day-To-Day": 2, DTD: 2, GTD: 2, Questionable: 2, Doubtful: 3, Out: 4 };
// Nov 28 (first live run): ESPN's status field lags its own notes and outlives the game it was about (Grayson Allen
// "Out" with "upgraded to probable for Saturday's game"; Landale "Out" from "out for Friday's game" on Saturday). So a
// report counts only when its note says he sits, nothing in it says he may play, and it's about a game still to come:
// the weekday it names is today or later (ET), or, naming none, it's under 24 hours old. Same rule as app/injuries.py.
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const SAYS_OUT = /\b(out|ruled out|won't play|will not play|inactive|sidelined|miss(es)?|doubtful)\b/;
const SAYS_MAYBE = /\b(probable|upgraded|available|questionable|game-time|expected to play|will play|cleared|in the lineup|return(s|ed)?)\b/;
const etYmd = d => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
export function reportCurrent(it, now = new Date()) {
  const c = (it?.comment || "").toLowerCase(), at = it?.at ? new Date(it.at) : null;
  if (!c || !SAYS_OUT.test(c) || SAYS_MAYBE.test(c) || !at || isNaN(at)) return false;
  const wd = WEEKDAYS.findIndex(w => c.includes(w));
  if (wd < 0) return now - at <= 24 * 3600e3 && at - now <= 3600e3;
  const d0 = new Date(etYmd(at) + "T12:00:00Z");                     // the report's own day (ET), noon UTC
  const day = new Date(d0.getTime() + ((wd - d0.getUTCDay() + 7) % 7) * 86400e3).toISOString().slice(0, 10);
  return day >= etYmd(now);
}
export function escalateStatus(sleeperStatus, reportStatus) {
  const r = INJ_RANK[reportStatus] ?? 0, s = INJ_RANK[sleeperStatus ?? ""] ?? 4;   // IR, Suspended, NA...: already out
  return r > s && (reportStatus === "Out" || reportStatus === "Doubtful") ? reportStatus : null;
}

// ---------- player book ----------
const STATUS_Q = { Probable: 0.9, "Day-To-Day": 0.75, GTD: 0.6, Questionable: 0.55, Doubtful: 0.2,
  Out: 0, IR: 0, Suspended: 0, NA: 0, DNR: 0, COV: 0 };
const OUT = new Set(["Out", "IR", "Suspended", "NA", "DNR", "COV"]);
const SHAKY = new Set(["Questionable", "Doubtful", "GTD", "Day-To-Day"]);
export const GAME_MINUTES = 150;
// first / second game back from a 5+ game absence, share of normal FP (2021-24, n=278 returns; research/out1.txt)
export const RETURN_RAMP = [0.86, 0.96];
// FAAB league? Sleeper sends a waiver budget either way. waiver_type 2 = FAAB is community-documented, not in
// Sleeper's published docs (review 2), so actual spending also counts: any roster with waiver_budget_used > 0.
export const usesFaab = (settings, rosters = []) => settings?.waiver_type === 2 || rosters.some(r => (r?.settings?.waiver_budget_used || 0) > 0);     // tip to final: used for relief sequencing AND when a relief swap is safe
export const B2B_FACTOR = 0.93, PRIOR_GAMES = 8;   // b2b/non-b2b play-rate ratio (availability_model.json)
// today's starters: expected points, + TODAY_KEEP for whoever is already in the slot, + TODAY_UPSIDE x the game's
// option value over the slot's keep-line. Nov 28 study (tools/today_study.mjs, 900 paired weeks, 3 seeds): no other
// keep bonus or upside weight was better on more than one seed (SYSTEM.md section 8), so these stay
export const TODAY_KEEP = 0.5, TODAY_UPSIDE = 1e-3;
// per-minute baseline and participation (BASELINE: copy of app/data/baseline_model.json, checked by tests/test_baseline.py)
export const BASELINE = { R: 200, M: 4, c: 10, part: [0.130, 0.366, 0.474, 0.607, 0.748, 0.929] };

export class Book {
  constructor({ scoring, players, priors, gamelog, weights, ctx, avail, usage, vol, priorMin, part, baseline, winTemp, absence, upside }) {
    // R, M, c the nightly trainer promoted (static/learned.json, app/train_models.py Baseline); factory BASELINE otherwise
    this.bl = { ...BASELINE, ...(baseline || {}) };
    // win-chance temperature the nightly trainer promoted (app/train_models.py WinChance): z x winTemp; 1 = as computed
    this.winTemp = winTemp || 1;
    this.priorMin = priorMin || {};      // pid -> [last season min/game, games] (per-minute baseline, research/baseline_fit.py)
    this.part = part || {};              // pid -> play-rate factor from recent participation (healthy players who sat)
    this.vol = vol || {};                // pid -> r: his own game-to-game spread vs his tier's (app/volatility.py)
    this.usage = usage || {};            // pid -> {date: [factor, reasons?]} teammates out etc. (app/usage.py)
    // Nov 28 (Queta / Robinson): teammate absences -> minutes (app/absence.py: pid -> {date: [f, reasons?, min, usual]})
    // and the upside model (app/upside.py, via static/learned.json): each absence bucket's outcome range
    this.absence = absence || {};
    this.upside = upside || null;
    this._situ = new Map();
    this.avail = avail || null;          // {model, players: {pid: {status, q: {date: p}}}} (app/availability.py)
    this.sc = scoring;
    this.ctx = ctx || {};                                 // "pid|date" -> {f, parts} matchup context (app/memory.py)
    this.w = weights || { rotowire: 0.5, model: 0.5 };   // learned from graded accuracy (app/experts.py)
    this.meta = {};                    // pid -> {name, team, pos, status}
    for (const [pid, [name, team, pos, status]] of Object.entries(players || {}))
      this.meta[pid] = { name, team, pos, status };
    this.prior = priors || {};
    this.games = {};                   // pid -> [{date, fp, min, gid}]
    for (const [pid, gs] of Object.entries(gamelog || {}))
      this.games[pid] = gs.map(([date, fp, min, gid]) => ({ date, fp, min, gid }));
    this.proj = {};                    // `${pid}|${date}` -> fp
  }
  _meta(row) {                         // freshest metadata rides on live stat/projection rows
    const p = row.player || {};
    const m = this.meta[row.player_id] || (this.meta[row.player_id] = {});
    if (p.first_name || p.last_name) m.name = `${p.first_name || ""} ${p.last_name || ""}`.trim();
    if (p.team) m.team = p.team;
    if (p.fantasy_positions) m.pos = p.fantasy_positions;
    if ("injury_status" in p) m.status = p.injury_status;
  }
  // Nov 28: the Worker's minute-by-minute read of ESPN's injury report (worker/src/injuries.js) can be ahead of
  // Sleeper's label by hours (Nov 16, Queta). A report only ever moves a player toward sitting (escalateStatus).
  // items = {"TEAM|name": {pid, status, ...}}. Returns the players changed.
  applyReports(items, now = new Date()) {
    const out = [];
    for (const it of Object.values(items || {})) {
      const m = it?.pid && this.meta[it.pid];
      if (!m || (m.team && it.team && m.team !== it.team) || !reportCurrent(it, now)) continue;
      const st = escalateStatus(m.status, it.status);
      if (st) { out.push({ pid: it.pid, from: m.status || null, to: st }); m.status = st; }
    }
    return out;
  }
  addStats(rows) {
    for (const r of rows || []) {
      this._meta(r);
      const st = r.stats || {};
      const mins = Number(st.min) || Number(st.sp || 0) / 60;   // some feeds only report seconds played
      if (!r.date || !(mins > 0)) continue;
      const list = this.games[r.player_id] || (this.games[r.player_id] = []);
      const i = list.findIndex(g => g.gid === r.game_id);
      const g = { date: r.date, fp: fantasyPoints(st, this.sc), min: mins, gid: r.game_id };
      if (i >= 0) list[i] = g; else list.push(g);
    }
    for (const l of Object.values(this.games)) l.sort((a, b) => a.date.localeCompare(b.date));
  }
  addProjections(rows) {
    for (const r of rows || []) {
      this._meta(r);
      if (r.date && r.stats) this.proj[`${r.player_id}|${r.date}`] = fantasyPoints(r.stats, this.sc);
    }
  }
  usageF(p, date) { return this.usage?.[p]?.[date]?.[0] ?? 1; }
  absF(p, date) { return this.absence?.[p]?.[date]?.[0] ?? 1; }
  // which upside bucket a game is in (app/upside.py bucket: count of edges at or below f); null = no model
  situB(p, date) {
    const U = this.upside; if (!U?.edges) return null;
    const f = this.absF(p, date); return U.edges.filter(e => f >= e).length;
  }
  // the bucket's average outcome multiplier: the projection moves by this much (1 in the normal bucket)
  situM(p, date) { const b = this.situB(p, date); return b == null ? 1 : (this.upside.mean?.[b] ?? 1); }
  // the bucket's outcome range: each quantile of Q times the bucket's multiplier at that level, re-sorted and
  // rescaled to mean 1 (the mean already moved the projection through situM)
  situQ(p, date, Q) {
    const b = this.situB(p, date), g = b == null ? null : this.upside.g?.[b];
    if (!g || g.every(v => v === 1)) return Q;
    let byQ = this._situ.get(b); if (!byQ) this._situ.set(b, byQ = new Map());
    if (byQ.has(Q)) return byQ.get(Q);
    const t = this.upside.taus, n = Q.length;
    const at = tau => { if (tau <= t[0]) return g[0]; if (tau >= t.at(-1)) return g.at(-1);
      const i = t.findIndex(x => x >= tau); return g[i - 1] + (g[i] - g[i - 1]) * (tau - t[i - 1]) / (t[i] - t[i - 1]); };
    const v = Q.map((x, k) => x * at((k + 0.5) / n)).sort((a, c) => a - c), m = v.reduce((a, c) => a + c, 0) / n;
    const out = m > 0 ? v.map(x => x / m) : Q;
    byQ.set(Q, out);
    return out;
  }
  name(p) { return this.meta[p]?.name || p; }
  team(p) { return this.meta[p]?.team; }
  pos(p) { return this.meta[p]?.pos || []; }
  status(p) { return this.meta[p]?.status || null; }
  // only FINAL games feed averages: a half-finished game would drag every projection down while it's live
  done(p) { const g = this.games[p] || []; return this.isFinal ? g.filter(x => this.isFinal(p, x.date)) : g; }
  avg(p) { const g = this.done(p); return g.length ? g.reduce((a, x) => a + x.fp, 0) / g.length : null; }
  baseline(p) {
    const g = this.done(p), cur = this.avg(p);
    // FP/G = points per minute x minutes per game, last season's rate and minutes weighted by how many games it had
    // (Nov 2: Julian Reese - 13 games at 31 min on a tanking team last season, now a bench player - showed 37.4)
    const pm = this.priorMin[p], mins = g.reduce((a, x) => a + (x.min || 0), 0);
    if (pm && this.prior[p] != null && pm[0] > 0 && g.length && mins > 0) {
      const B = this.bl, w = pm[1] / (pm[1] + B.c), rateLast = this.prior[p] / pm[0];
      const rate = (g.reduce((a, x) => a + x.fp, 0) + B.R * w * rateLast) / (mins + B.R * w);
      const mpg = (mins + B.M * w * pm[0]) / (g.length + B.M * w);
      return rate * mpg;
    }
    let prior = this.prior[p];
    if (prior == null) {
      const f = Object.entries(this.proj).filter(([k]) => k.startsWith(p + "|")).map(([, v]) => v);
      prior = f.length ? f.reduce((a, b) => a + b, 0) / f.length : (cur ?? 0);
    }
    if (cur == null) return prior;
    return (g.length * cur + PRIOR_GAMES * prior) / (g.length + PRIOR_GAMES);
  }
  gameMu(p, date) {
    // sources blended by graded accuracy: plain model, model x matchup context, RotoWire
    const base = this.baseline(p), pr = this.proj[`${p}|${date}`], c = this.ctx?.[`${p}|${date}`];
    const srcs = [[this.w.model ?? 1 / 3, base]];
    if (c?.f) srcs.push([this.w.ctx ?? 1 / 3, base * c.f]);
    if (pr > 0) srcs.push([this.w.rotowire ?? 1 / 3, pr]);
    if (this.w.usage) srcs.push([this.w.usage, base * this.usageF(p, date)]);
    let tw = srcs.reduce((a, [w]) => a + w, 0);
    if (tw <= 0) { srcs.splice(0, srcs.length, [1, base]); tw = 1; }   // weighted sources missing (no RotoWire line): model
    return Math.round((srcs.reduce((a, [w, v]) => a + w * v, 0) / tw) * (this.w.scale ?? 1) * this.situM(p, date) * 10) / 10;
  }
  // P(he plays that game). From the job's availability model when it matches his current status (designation
  // rates, reported return timelines, historical return hazard); otherwise the same model from status alone,
  // j = how many of his team's games come before this one.
  playProb(p, daysAhead, b2b, date, j = 0) {
    const st = this.status(p), a = this.avail?.players?.[p], M = this.avail?.model || DEFAULT_AVAIL;
    let q;
    // No designation and the game tips today: the rate at the last check before tip (0.999 this season, back-to-backs
    // included). Further out, the next-game rate from the curve: he can still pick up a designation by then
    // (review 3, finding 2: 0.999 was used for a next game days away; this season's next-game rate is 0.958).
    const gameday = !st && daysAhead === 0 && M.healthy_gameday != null;
    if (a && a.status === st && date && a.q[date] != null) q = a.q[date];
    else if (gameday) q = M.healthy_gameday * (this.part[p] ?? 1);
    else if (!st) q = healthyAt(M, (j ?? 0) + 1) * (this.part[p] ?? 1);   // a healthy player who's been sitting plays less
    else q = statusChain(M, st, j, a?.missed || 0);   // status changed since the job ran: keep his missed count
    if (b2b && !gameday) q *= B2B_FACTOR;
    return Math.round(q * 100) / 100;
  }
}

// status-only version of app/availability.py (missed-so-far unknown -> 0); copy of app/data/availability_model.json
const DEFAULT_AVAIL = {"by_k": [0.503, 0.302, 0.252, 0.25, 0.226, 0.18, 0.157, 0.218], "k9_12": 0.117, "k13_20": 0.118, "healthy": 0.944, "designation": {"Probable": 0.866, "Questionable": 0.483, "Doubtful": 0.042, "Out": 0.0, "_source": "isheplayingtonight.com/nba-injuries/questionable-play-rate: published summary table (first official-report designation vs minutes played, 2,007 player-games, Jan-Oct 2026), read once by hand; no scraper. Per-category n: Probable 351, Questionable 1,367, Doubtful 289."}, "healthy_curve": {"ahead": [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 30], "q": [0.944, 0.923, 0.907, 0.897, 0.888, 0.882, 0.874, 0.867, 0.862, 0.858, 0.85, 0.848], "_source": "2021-24 box-score panel, top-100 players: P(plays a non-b2b team game N games after a game he played); n=16,500 at N=1"}, "k21p": 0.118};
const DESIG = { Probable: "Probable", Questionable: "Questionable", GTD: "Questionable", DTD: "Questionable", "Day-To-Day": "Questionable", Doubtful: "Doubtful" };
// P(an undesignated player plays a non-b2b game n games ahead): 0.944 next game, ~0.85 long run (history)
export function healthyAt(M, n) {
  const c = M.healthy_curve; if (!c) return M.healthy ?? 0.92;
  if (n <= c.ahead[0]) return c.q[0];
  for (let i = 1; i < c.ahead.length; i++) if (n <= c.ahead[i])
    return c.q[i - 1] + (c.q[i] - c.q[i - 1]) * (n - c.ahead[i - 1]) / (c.ahead[i] - c.ahead[i - 1]);
  return c.q.at(-1);
}
// learned next-game rate for a listed player by games missed (nightly trainer, app/train_models.py PlayFirst, Nov 27):
// in the job's availability model as M.first_game; null = none learned for this status (factory rule below)
const FIRST_GROUP = { ...DESIG, Out: "Out" };
const missedBucket = m => (m = m | 0) <= 0 ? "0" : m === 1 ? "1" : m <= 3 ? "2-3" : "4+";
export function firstGame(M, st, missed, gameday = false) {
  const g = FIRST_GROUP[st], v = g && M?.first_game?.[gameday ? "gameday" : "ahead"]?.[g]?.[missedBucket(missed)];
  return v == null ? null : v;
}
function hazardK(M, k) { return k <= 8 ? M.by_k[k - 1] : k <= 12 ? M.k9_12 : k <= 20 ? M.k13_20 : (M.k21p ?? M.k13_20); }
// k0 = games already missed (from the job's last run); without it a long absence restarted as a fresh one
function statusChain(M, st, j, k0 = 0) {
  let S = 1, k = k0;
  for (let i = 0; i <= j; i++) {
    let r;
    const lf = i === 0 ? firstGame(M, st, k0) : null;
    if (i === 0) r = lf ?? (DESIG[st] ? M.designation[DESIG[st]] : OUT.has(st) ? 0 : 1);
    else r = hazardK(M, Math.max(1, k));
    if (i === 0 && (DESIG[st] || lf != null) && j === 0) return r;
    S *= 1 - r; k++;
  }
  return (1 - S) * healthyAt(M, j + 1);
}

// share of real managers who lock a game scoring `ratio` x the bar (rows from app/league_study.py)
export function humanLockRate(rows, ratio) {
  const r = (rows || []).find(x => ratio >= x.lo && ratio < x.hi);
  return r ? r.lock_rate : ratio >= 1 ? 1 : 0;
}

// eligibility from recorded lineup snapshots: true/false once the game's lineup was frozen at tip, else null
// Copies of the week's matchups from other Sleeper hosts, attached to each primary matchup as .alt (Nov 1: three
// hosts, three different scores for the same matchup). disagree = the copies' totals differ for this roster.
export function mergeMatchups(primary, alts = []) {
  return (primary || []).map(m => {
    const alt = alts.filter(Array.isArray).map(a => a.find(x => x.roster_id === m.roster_id)).filter(Boolean)
      .map(x => ({ starters: x.starters, starters_points: x.starters_points, players_points: x.players_points, points: x.points }));
    return { ...m, alt, disagree: alt.some(x => x.points !== m.points) };
  });
}
// the bar calibration to use from the other-leagues study: its best scale, only if the gain's 95% interval excludes 0
// ...and only from a study whose bars used the right volatility tier for each player (tier_units is written by
// app/league_study.py since review 3: before that every player got the bench tier, which inflated the study's bars and
// produced the x0.90)
export function studyBarScale(study) {
  const b = study?.best_scale;
  return study?.tier_units && b && b.scale !== 1 && Array.isArray(b.ci95_vs_current) && b.ci95_vs_current[0] > 0 ? b.scale : 1;
}
// Lineup records -> was a game lockable? A record is final once frozen at tip (or once the game has tipped, when the
// caller passes tipped(pid, date)). The record's slot is returned too (an unlocked game can still be moved with him to
// another starting slot and locked there; docs/SYSTEM.md section 1): eligFromSnaps(...).slot(pid, date) -> {slot, i, benched} | null. Sleeper's rule (its own
// message, Nov 15): a game is ineligible if he "was not in the starting lineup at the scheduled game time OR was moved to
// bench since the game began". Moving between starting slots keeps it lockable; any trip to the bench loses it.
// No record for a date the tracker covered = he wasn't on the roster that day (Nov 15: Neemias Queta's 52 from before
// he was picked up was offered as a lock): not lockable. No record on a date before tracking: unknown (null).
// The backend's copy of Sleeper's lock record -> this team's {player: locked game id}, or null when it can't be trusted
// (no token, token rejected, or nothing fetched yet), in which case the engine falls back to marks and lineup records.
// The score as Sleeper's app shows it mid-week: the locked slots only, each at the game it's locked on. The public
// feed's matchup points don't match it (Nov 27, week 6: feed 387.5 vs 439.5, app 169.0 vs 428.5): its slot points show
// a starter's latest game even when an earlier one is locked, and it counts unlocked slots too.
export const lockedTotal = plan => Math.round((plan?.slots || []).filter(s => s.st === "locked").reduce((a, s) => a + (s.game?.fp || 0), 0) * 10) / 10;
export function sleeperLocksFor(sl, rosterId) {
  if (!sl || sl.status !== "ok" || !sl.teams) return null;
  return sl.teams[String(rosterId)] || {};
}
// Merge two lineup-record sets (the job's and the Worker's minute-level one): the second wins, but "benched" (he was
// on the bench at some point after the game began) sticks if either saw it. ("left" = the Nov 15 records written
// while the rule was "any slot change"; read as benched so nothing unlockable is offered for the rest of week 4.)
export function mergeSnaps(a = {}, b = {}) {
  const out = { ...a };
  const bn = r => !!(r?.benched || r?.left);
  for (const [k, v] of Object.entries(b || {})) out[k] = (bn(a[k]) || bn(v)) ? { ...a[k], ...v, benched: true } : { ...a[k], ...v };
  return out;
}
export function eligFromSnaps(snaps, overrides = {}, tipped = null) {
  const days = new Set(Object.keys(snaps || {}).map(k => k.split("|")[0]));
  const final = (s, pid, date) => s && (s.frozen || (tipped ? tipped(pid, date) : false));
  const f = (pid, date) => {
    const k = `${date}|${pid}`;
    if (k in overrides) return !!overrides[k];
    const s = snaps?.[k];
    if (s) return final(s, pid, date) ? s.slot != null : null;
    return days.has(date) ? false : null;
  };
  f.slot = (pid, date) => {
    const k = `${date}|${pid}`, s = snaps?.[k];
    if (k in overrides || !final(s, pid, date) || s.slot == null) return null;
    return { slot: s.slot, i: s.i ?? null, benched: !!(s.benched || s.left) };
  };
  return f;
}

// ---------- schedule ----------
export function weekDays(schedule, week) {
  const d = schedule.filter(g => g.week === week).map(g => g.date).sort();
  if (!d.length) return [];
  const s = new Date(d[0] + "T12:00:00Z"); s.setUTCDate(s.getUTCDate() - ((s.getUTCDay() + 6) % 7));
  return [...Array(7)].map((_, i) => { const x = new Date(s); x.setUTCDate(s.getUTCDate() + i); return x.toISOString().slice(0, 10); });
}
export function teamGames(schedule) {
  const out = {};
  for (const g of schedule) for (const [side, other] of [["home", "away"], ["away", "home"]]) {
    const t = g[side]?.team; if (!t) continue;
    (out[t] ||= {})[g.date] = { opp: g[other]?.team || "", home: side === "home", status: g.status };
  }
  return out;
}
const addDays = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const dayDiff = (a, b) => Math.round((new Date(a + "T12:00:00Z") - new Date(b + "T12:00:00Z")) / 864e5);

const day3 = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });

// Max-weight assignment of rows to columns (null = forbidden). Hungarian algorithm (O(n^3)) on
// cost = -value, with one zero-value dummy column per row so any row may stay empty.
export function maxAssign(value) {
  const n = value.length; if (!n) return [];
  const C = value[0].length, m = C + n, BIG = 1e7;
  const cost = (i, j) => (j < C ? (value[i][j] == null ? BIG : -value[i][j]) : 0);
  const u = new Float64Array(n + 1), v = new Float64Array(m + 1), p = new Int32Array(m + 1), way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0;
    const minv = new Float64Array(m + 1).fill(Infinity), used = new Uint8Array(m + 1);
    do {
      used[j0] = 1; const i0 = p[j0]; let delta = Infinity, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const cur = cost(i0 - 1, j - 1) - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) { if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta; }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const ans = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j] && j - 1 < C && value[p[j] - 1][j - 1] != null) ans[p[j] - 1] = j - 1;
  return ans;
}

// ---------- the week plan ----------
const ROTATE_MIN = 0.5;     // pts of expected final a slot swap must add to be suggested
export class WeekPlan {
  constructor({ Q, book, schedule, week, today, now, rosterPositions, roster, matchup, rosters, tips, elig, locks, sleeperLocks }) {
    Object.assign(this, { Q: Array.isArray(Q) ? Q : Q.quantiles, QT: Array.isArray(Q) ? null : Q.tiers,
                          b: book, week, today, now: now || new Date(), roster, matchup, tips: tips || {} });
    this.gstatus = {};
    for (const g of schedule) for (const side of ["home", "away"]) if (g[side]?.team) this.gstatus[`${g.date}|${g[side].team}`] = g.status;
    this.days = weekDays(schedule, week);
    this.tg = teamGames(schedule);
    this.slots = rosterPositions.filter(s => s !== "BN" && s !== "IR");
    this.rostered = new Set(rosters.flatMap(r => r.players || []));
    this.elig = elig || (() => null);
    this.locks = locks || {};
    // Sleeper's own lock record for this team (get_matchup_legs.starters_games: player -> locked game id), read by the
    // backend with Ryan's login (Nov 16). When present it is the truth: a starter in it is locked on exactly that game,
    // a starter not in it is not locked (manual marks and the slot-score guess are skipped).
    this.sleeperLocks = sleeperLocks || null;
    if (!book.isFinal) book.isFinal = (p, d) => this.final(p, d);
  }
  teamDays(t) { return Object.keys(this.tg[t] || {}).filter(d => this.days.includes(d)).sort(); }
  // a game counts as played only once it's final (schedule says complete, or 4 h past tip if the schedule lags)
  final(p, d) {
    if (this.gstatus[`${d}|${this.b.team(p)}`] === "complete") return true;
    const t = this.tip(p, d);
    return t ? this.now - new Date(t) > 4 * 3600e3 : d < this.today;
  }
  played(p) { return (this.b.games[p] || []).filter(g => this.days.includes(g.date) && this.final(p, g.date)); }
  livePlayed(p) { return (this.b.games[p] || []).filter(g => this.days.includes(g.date) && !this.final(p, g.date)); }
  tip(p, d) { return this.tips[`${d}|${this.b.team(p)}`]; }
  qOf(p) { return volQ(tierQ(this.QT, this.b.baseline(p), this.Q), this.b.vol?.[p]); }
  tipped(p, d) { const t = this.tip(p, d); return t ? new Date(t) <= this.now : d < this.today; }
  upcoming(p) {
    const t = this.b.team(p), done = new Set(this.played(p).map(g => g.date)), all = Object.keys(this.tg[t] || {});
    // coming back from 5+ straight missed games: his first two games back run below normal (RETURN_RAMP)
    const last = this.b.done(p).at(-1)?.date, gone = last ? all.filter(d => d > last && d < this.today && this.final(p, d)).length : 0;
    const ramp = gone >= 5 && !OUT.has(this.b.status(p)) ? RETURN_RAMP : [];
    return this.teamDays(t).filter(d => !done.has(d) && !this.tipped(p, d)).map((d, j) => {
      const b2b = all.includes(addDays(d, -1));
      return { date: d, mu: ramp[j] ? Math.round(this.b.gameMu(p, d) * ramp[j] * 10) / 10 : this.b.gameMu(p, d), q: this.b.playProb(p, dayDiff(d, this.today), b2b, d, j), Q: this.b.situQ(p, d, this.qOf(p)),
               opp: this.tg[t][d].opp, b2b, tip: this.tip(p, d) };
    });
  }
  // A starter's score as his SLOT counts it: starters_points (these sum to the matchup score). players_points can
  // differ (Oct 31: Mamukelashvili's slot counted 21 while players_points said 33.5), so it's only the fallback.
  slotPoints(p) {
    const i = (this.matchup.starters || []).indexOf(p), sp = this.matchup.starters_points;
    return i >= 0 && Array.isArray(sp) && sp[i] != null ? sp[i] : this.matchup.players_points?.[p];
  }
  // the same slot's score in every copy of the matchup we fetched (Sleeper's servers can disagree)
  slotCandidates(p) {
    return [this.matchup, ...(this.matchup.alt || [])].map(m => {
      const i = (m.starters || []).indexOf(p);
      return i >= 0 && Array.isArray(m.starters_points) && m.starters_points[i] != null ? m.starters_points[i] : m.players_points?.[p];
    }).filter(v => v != null);
  }
  lockState(p) {
    const pl = this.played(p);
    if (this.sleeperLocks) {
      const gid = this.sleeperLocks[p];
      if (gid) {
        const g = pl.find(x => String(x.gid) === String(gid));
        if (g) return { st: "locked", g, source: "sleeper" };
        // the game isn't in our box scores yet: take the score his slot shows, dated by the earliest game it matches
        const cands = this.slotCandidates(p).filter(v => v).map(v => Math.round(v) / 10);
        const hit = cands.map(pts => pl.find(x => Math.abs(x.fp - pts) < 0.01)).filter(Boolean).sort((a, b) => (a.date < b.date ? -1 : 1))[0];
        return { st: "locked", g: hit || (cands.length ? { date: null, fp: cands[0], gid } : null), source: "sleeper" };
      }
    }
    if (!this.sleeperLocks && this.locks[p] === true) {
      // 1) the game you marked (saved as "pid|date" when you tap "I locked this")
      const dated = Object.keys(this.locks).filter(k => k.startsWith(`${p}|`) && this.locks[k] === true).map(k => k.slice(p.length + 1)).sort().at(-1);
      const gd = dated && pl.find(x => x.date === dated);
      if (gd) return { st: "locked", g: gd };
      // 2) else the game whose score Sleeper shows for his slot, not his latest game (Oct 29: Gobert's locked 55 turned
      //    into Wednesday's 12.5). Sleeper's servers can disagree (Nov 1: Durant 54.5 on one, his later 34 on another,
      //    i.e. that copy lost the lock): a lock freezes an EARLIER game, so the earliest game any copy shows wins.
      //    A 0 is treated as missing (Sleeper briefly returns zeros while recomputing), a locked game is never a 0.
      const cands = this.slotCandidates(p).filter(v => v).map(v => Math.round(v) / 10);
      const hit = cands.map(pts => pl.find(x => Math.abs(x.fp - pts) < 0.01)).filter(Boolean).sort((a, b) => (a.date < b.date ? -1 : 1))[0];
      const g = hit || (cands.length ? { ...(pl.at(-1) || { date: null }), fp: cands[0] } : pl.at(-1));
      return { st: "locked", g: g || null };
    }
    const lv = this.livePlayed(p);
    // tipped but no stat line yet (Sleeper's first box score row lags the tip by a few minutes): still live, 0 so far.
    // Without this, a game in its first minutes vanished and the slot looked like it had nothing left.
    const t = this.b.team(p), done = new Set((this.b.games[p] || []).map(g => g.date));
    const fresh = this.teamDays(t).find(d => this.tipped(p, d) && !this.final(p, d) && !done.has(d));
    const liveG = lv.length ? lv.at(-1) : fresh && !OUT.has(this.b.status(p)) && this.elig(p, fresh) !== false ? { date: fresh, fp: 0, min: 0, gid: null } : null;
    const raw = this.slotPoints(p);
    // Playing now, but his slot still shows a finished game's score and not the live one: that game is locked (an unlocked
    // slot shows the live points). Nov 15: the opponent's Anthony Davis (79.5 locked, live 27), Alexander-Walker (46)
    // and Jalen Johnson (75.5) were counted at their live games, which put his projected final below his score.
    if (liveG && raw && !this.sleeperLocks && this.locks[p] !== false) {
      const pts = Math.round(raw) / 10, hit = Math.abs(pts - liveG.fp) >= 0.01 && pl.filter(g => Math.abs(g.fp - pts) < 0.01).at(-1);
      if (hit) return { st: "locked", g: hit, inferred: true };
    }
    if (liveG) return { st: "live", g: liveG };
    if (!pl.length || raw == null) return { st: "none", g: null };
    // Sleeper shows 0 for his slot in every copy AND his team has finished a game since his last one that he sat while
    // in the lineup: that game became the slot's game (0) and the earlier score is gone (review 3, finding 4; other
    // Lock-In leagues: 423 of 1,200 such mid-week cases). A 0 with no such game is still read as a glitch.
    const lastD = pl.at(-1).date;
    if (this.slotCandidates(p).every(v => !v) &&
        this.teamDays(t).some(dd => dd > lastD && !done.has(dd) && this.final(p, dd) && this.elig(p, dd) === true))
      return { st: "none", g: null, wiped: pl.at(-1) };
    const pts = Math.round(raw) / 10;
    // Sleeper's points for a starter = his locked game, or else his latest COUNTABLE game. So an earlier game
    // matching means "locked" only if his latest game was countable (played from a starting slot).
    // locks[p] === false is the manager saying "not locked" (overrides the inference).
    const countable = pl.filter(g => this.elig(p, g.date) !== false), latest = countable.at(-1) || pl.at(-1);
    if (!this.sleeperLocks && this.locks[p] !== false && countable.length && this.elig(p, pl.at(-1).date) !== false)
      for (const g of countable.slice(0, -1)) if (Math.abs(g.fp - pts) < 0.01 && Math.abs(latest.fp - pts) >= 0.01) return { st: "locked", g, inferred: true };
    const last = pl.at(-1);
    // Lockable only if the lineup record says he played it from a starting slot and he hasn't been benched since. Sleeper's slot
    // score is no evidence: it shows a player's latest game in whatever slot he sits in now, including a game played
    // from the bench, in another slot, or before he was on the roster (Nov 15: Queta's pre-pickup 52 and Okongwu's
    // 39 from UTIL, moved to C, were both offered as locks). The Oct 31 rule that read matching points as "it counted"
    // is gone; the Worker's minute-level lineup record makes the record reliable.
    const e = this.elig(p, last.date);
    // Not lockable (played from the bench / benched since) -- but whatever his slot shows still COUNTS if he doesn't
    // play again this week (Sleeper scores a slot with its latest countable game). With no games left that's simply
    // his score: keep it (Nov 15: the opponent's Caruso showed 40.5 and was counted as 0).
    const shown = pts > 0 ? { date: (pl.find(g => Math.abs(g.fp - pts) < 0.01) || last).date, fp: pts } : null;
    if (e === false) return shown && !this.upcoming(p).length ? { st: "open", g: shown, kept: true } : { st: "bench", g: last };
    // moved to the bench after the game began: gone for good, even if he's back in a starting slot now. Moving between
    // starting slots is fine (Sleeper; Nov 15 Okongwu: played in UTIL, benched, then put in C -> "ineligible").
    const at = this.elig.slot?.(p, last.date);
    if (e === true && at?.benched) return shown && !this.upcoming(p).length ? { st: "open", g: shown, kept: true } : { st: "moved", g: last, from: at.slot };
    return { st: e === true ? "open" : "confirm", g: last };
  }
  // opts.opp = the opponent's outlook ({mean, var}) -> matchup-aware lock calls
  // Nov 26 (Ryan): a lock can't move, but an unlocked finished game moves with its player to any starting slot he
  // fits (starting slot to starting slot keeps it lockable). So before locking, a score can be seated where it costs
  // the rest of the lineup least: Luka's 70 locked at PG instead of UTIL keeps UTIL open for anyone. opts.rotate:
  // try swapping each lockable starter with another open starter (or an empty slot) when both fit, keep the swap
  // that raises the expected final most (by more than ROTATE_MIN, so ties don't make you shuffle), repeat.
  build(opts = {}) {
    const base = this.buildOnce(opts);
    if (!opts.rotate) return base;
    const st0 = this.matchup.starters || [], ls = {};
    for (const p of st0) if (p && p !== "0") ls[p] = this.lockState(p);
    let S = st0.slice();
    const movable = i => { const p = S[i]; return !p || p === "0" || ls[p]?.st === "open" || ls[p]?.st === "none" || ls[p]?.st === "confirm"; };
    const lockableAt = (S, i) => S[i] && S[i] !== "0" && (ls[S[i]]?.st === "open" || ls[S[i]]?.st === "confirm") && !ls[S[i]]?.kept;
    const variant = (S, P) => {
      const c = Object.create(WeekPlan.prototype);
      Object.assign(c, this, { matchup: { ...this.matchup, starters: S, starters_points: P } });
      c.lockState = p => ls[p] || this.lockState(p);   // a swap changes the seat, not whether his game is lockable
      return c;
    };
    let P = Array.isArray(this.matchup.starters_points) ? this.matchup.starters_points.slice() : null;
    let best = base, moves = [];
    for (let round = 0; round < 3; round++) {
      let pick = null;
      for (let i = 0; i < this.slots.length; i++) for (let j = i + 1; j < this.slots.length; j++) {
        if (!movable(i) || !movable(j) || (!lockableAt(S, i) && !lockableAt(S, j))) continue;
        const a = S[i], q = S[j], ea = !a || a === "0", eq = !q || q === "0";
        if ((!ea && !fits(this.slots[j], this.b.pos(a))) || (!eq && !fits(this.slots[i], this.b.pos(q)))) continue;
        const S2 = S.slice(); [S2[i], S2[j]] = [q || "0", a || "0"];
        const P2 = P && P.slice(); if (P2) [P2[i], P2[j]] = [P2[j] ?? 0, P2[i] ?? 0];
        const plan = variant(S2, P2).buildOnce(opts), gain = plan.outlook.mean - best.outlook.mean;
        if (gain > ROTATE_MIN && (!pick || gain > pick.gain)) {
          // described from the player whose score is the point: the lockable one with the bigger score
          const sc = k => (lockableAt(S, k) ? ls[S[k]].g?.fp ?? 0 : -1), [f, t] = sc(i) >= sc(j) ? [i, j] : [j, i];
          pick = { gain, plan, S2, P2, i: f, j: t, q: !S[t] || S[t] === "0" ? null : S[t] };
        }
      }
      if (!pick) break;
      moves.push({ pid: S[pick.i], name: this.b.name(S[pick.i]), from: this.slots[pick.i], to: this.slots[pick.j], fromIdx: pick.i, toIdx: pick.j,
                   withPid: pick.q, withName: pick.q ? this.b.name(pick.q) : null, gain: Math.round(pick.gain * 10) / 10 });
      S = pick.S2; P = pick.P2; best = pick.plan;
    }
    if (!moves.length) return { ...base, rotation: [] };
    // say it where it's acted on: in the lock call itself ("Move Luka UTIL → PG, then lock — 70.0"; the phone alert
    // takes its title from the part before " — "), else as its own step first; and on the slot cards
    const mv = m => `Move ${m.name} ${m.from} → ${m.to}${m.withName ? ` (${m.withName} → ${m.from})` : ""}`;
    const actions = best.actions.map(a => {
      const m = (a.kind === "lock" || a.kind === "confirm") && moves.find(y => y.pid === a.pid);
      return m ? { ...a, rotate: m, text: a.kind === "lock" ? `${mv(m)}, then lock — ${a.text.split(" — ")[1]}` : `${mv(m)} first. ${a.text}` } : a;
    });
    const pre = moves.filter(m => !actions.some(a => a.rotate === m)).map(m => ({ kind: "rotate", slot: m.to, pid: m.pid, t: "", by: "",
      text: `${mv(m)}: +${m.gain.toFixed(1)} expected (his score can still be locked there, and ${m.from} stays open for more players)` }));
    for (const x of best.slots) { const m = moves.find(y => y.pid === x.pid); if (m) x.movedFrom = m.from; }
    return { ...best, rotation: moves, actions: [...pre, ...actions] };
  }

  buildOnce(opts = {}) {
    const Q = this.Q, starters = this.matchup.starters || [], r1 = v => Math.round(v * 10) / 10;
    const reserve = new Set(this.roster.reserve || []);
    const players = (this.roster.players || []).filter(p => !reserve.has(p));
    const ls = {}; for (const p of players) ls[p] = this.lockState(p);
    const locked = new Set(starters.filter(p => ls[p]?.st === "locked"));
    const liveNow = new Set(starters.filter(p => ls[p]?.st === "live"));   // game in progress: slot committed today
    const cont = {};
    for (const p of players) if (!locked.has(p)) {
      const u = this.upcoming(p), cs = contStats(Q, u);
      cont[p] = { W: u.length ? cs.W[0] : 0, sd: u.length ? cs.sd[0] : 0, u };
    }

    // ---- 1) rest-of-week assignment, solved jointly ---------------------------------------------
    // Every open slot gets one player for the rest of the week (or its own pending game, locked in place).
    // value(slot, p) = p's continuation value W_p; for the slot's own starter with a lockable game,
    // max(score, W_p). Max-weight assignment picks the best combination across ALL slots at once, and a
    // lock's bar is its true opportunity cost: (best total if this slot can't lock) - (best total of
    // everything else without this slot and player).
    const open = this.slots.map((s, i) => ({ s, i, p: starters[i] })).filter(x => !locked.has(x.p) && !liveNow.has(x.p));
    const pool = Object.keys(cont).filter(p => !liveNow.has(p));
    const lockable = {};
    for (const x of open) { const st = ls[x.p]?.st; if (st === "open" || st === "confirm") lockable[x.i] = ls[x.p].g; }
    const val = (x, p, allowLock = true) => {
      if (!fits(x.s, this.b.pos(p))) return null;
      const W = cont[p].W, stay = p === x.p ? 0.01 : 0;   // tie-break: don't shuffle players between equivalent slots
      return (allowLock && p === x.p && lockable[x.i] ? Math.max(lockable[x.i].fp, W) : W) + stay;
    };
    const solve = (rows, cols, noLock = null) => {
      if (!rows.length) return { total: 0, pick: [] };
      const m = rows.map(x => cols.map(p => val(x, p, x.i !== noLock)));
      const pick = maxAssign(m);
      let total = 0;
      pick.forEach((c, r) => { if (c >= 0 && c < cols.length && m[r][c] != null) total += m[r][c]; });
      return { total, pick: pick.map(c => (c >= 0 && c < cols.length ? cols[c] : null)) };
    };
    // A slot isn't limited to one player's games: on days its player doesn't play, an eligible player the
    // solution leaves idle can take the slot (rotate in, lock or pass, rotate back). Value of a stream = stopping
    // value over the merged games, one per day (the better one when two play the same day). Each idle player's
    // games go to ONE slot only (review 2, finding 1): greedily, the (player, slot) pair with the largest gain.
    const merged = (ds, extra) => { const byDay = {}; for (const g of [...ds, ...extra]) if (!byDay[g.date] || g.mu * g.q > byDay[g.date].mu * byDay[g.date].q) byDay[g.date] = g; return Object.keys(byDay).sort().map(d => byDay[d]); };
    // `from`: the players available (Nov 10: the 'lock' side of every bar let the locked player's own later games
    // fill other slots, understating Luka's bar by ~28). A slot holding a lockable score is worth at least that
    // score, so bench games only add value above it (else stream gains were overstated on both sides).
    const streams = (rows, sol, from = pool, noLock = null) => {
      const games = {}, Wr = {}, gain = {}, owner = {}, floor = {};
      rows.forEach((x, r) => {
        const a = sol.pick[r];
        floor[x.i] = a && a === x.p && lockable[x.i] && x.i !== noLock ? lockable[x.i].fp : 0;
        games[x.i] = a ? cont[a].u : []; Wr[x.i] = a ? Math.max(floor[x.i], cont[a].W) : 0; gain[x.i] = 0;
      });
      const used = new Set(sol.pick.filter(Boolean)), idle = from.filter(p => !used.has(p) && cont[p].u.length);
      for (;;) {
        let best = null;
        for (const p of idle) for (const x of rows) {
          if (!sol.pick[rows.indexOf(x)] || !fits(x.s, this.b.pos(p))) continue;
          const ds = merged(games[x.i], cont[p].u), w = Math.max(floor[x.i], contStats(Q, ds).W[0] || 0), d = w - Wr[x.i];
          if (d > 1e-9 && (!best || d > best.d)) best = { p, x, ds, w, d };
        }
        if (!best) break;
        games[best.x.i] = best.ds; Wr[best.x.i] = best.w; gain[best.x.i] += best.d; owner[best.p] = best.x.i; idle.splice(idle.indexOf(best.p), 1);
      }
      return { gain, games, owner, total: Object.values(gain).reduce((a, b) => a + b, 0) };
    };
    const main = solve(open, pool), mainStreams = streams(open, main);
    const assignedTo = {}; open.forEach((x, r) => { assignedTo[x.i] = main.pick[r]; });
    // opts.lockBias: your lock style, moving the bar by a share (-0.2 = lock at 80% of it, safer; +0.2 = wait for
    // 120%, gamble). opts.force: {pid: "lock" | "pass"} - a what-if that overrides the call for that slot.
    // opts.barScale: calibration of every bar from real Lock-In leagues (app/league_study.py replays the lock rule
    // with the bar scaled; used only when the gain's 95% interval excludes 0 - Nov 10: x0.90, +2.2% of projection,
    // CI 0.4-4.1%, 6,788 lineup-checked starter-weeks). Applied before your lock style.
    const barScale = opts.barScale > 0.5 && opts.barScale < 1.5 ? opts.barScale : 1;
    const bias = Math.max(-0.3, Math.min(0.3, opts.lockBias || 0)), force = opts.force || {};
    const willLock = new Set(), bars = {}, altFor = {}, surety = {};
    for (const x of open) {
      const g = lockable[x.i]; if (!g) continue;
      const noLock = solve(open, pool, x.i), restRows = open.filter(y => y.i !== x.i);
      const restPool = pool.filter(p => p !== x.p);
      const rest = solve(restRows, restPool), passStreams = streams(open, noLock, pool, x.i);
      // opportunity cost with rotation on both sides: everything (this slot passing) - everything else
      const restStreams = streams(restRows, rest, restPool);
      bars[x.i] = barScale * Math.max(0, noLock.total + passStreams.total - rest.total - restStreams.total);
      (this.barDebug ||= {})[x.p] = { noLock: +noLock.total.toFixed(1), noLockStreams: +passStreams.total.toFixed(1), rest: +rest.total.toFixed(1),
        restStreams: +restStreams.total.toFixed(1), slotGets: noLock.pick[open.indexOf(x)] && this.b.name(noLock.pick[open.indexOf(x)]),
        ownW: +(cont[x.p]?.W || 0).toFixed(1), ownGames: (cont[x.p]?.u || []).map(g => [g.date, +g.mu.toFixed(1), g.q]),
        noLockPick: open.map((y, r) => [y.s, noLock.pick[r] && this.b.name(noLock.pick[r]), +(val(y, noLock.pick[r], y.i !== x.i) ?? 0).toFixed(1)]),
        restPick: restRows.map((y, r) => [y.s, rest.pick[r] && this.b.name(rest.pick[r])]) };
      altFor[x.i] = noLock.pick[open.indexOf(x)];
      // lock certainty: simulate what this slot ends with if you pass (its games for the rest of the week, played
      // by the stopping rule) and count how often that beats the score in hand
      // (if you pass, this slot also uses games other slots would have had: that expected cost is added to the score,
      // so the simulated pass averages the bar - Nov 9: Jerome showed 'lock' at 29% certainty without it)
      // the simulation lives in the same calibrated world as the bar: projections x barScale (so a 'lock' call never
      // shows under 50% certainty)
      const pg = (passStreams.games[x.i] || []).map(gm => ({ ...gm, mu: gm.mu * barScale })), wPass = pg.length ? contStats(Q, pg).W[0] || 0 : 0;
      surety[x.i] = passOdds(Q, pg, g.fp + Math.max(0, wPass - bars[x.i]), x.i + 1);
      if (g.fp >= bars[x.i] * (1 + bias) && (ls[x.p].st === "open" || ls[x.p].st === "confirm")) willLock.add(x.p);
    }
    const forceCall = x => (force[x.p] === "lock" || force[x.p] === "pass") && lockable[x.i] && (ls[x.p].st === "open" || ls[x.p].st === "confirm") ? force[x.p] : null;
    for (const x of open) { const f = forceCall(x); if (f === "lock") willLock.add(x.p); else if (f === "pass") willLock.delete(x.p); }

    // ---- 1b) matchup outlook + matchup-aware lock calls ------------------------------------------
    // Each slot: expected points (ev) and spread (sd). Locked = known. Waiting/open = the spread of the score the
    // stopping rule actually ends on (contStats), from the player's own volatility tier. Live games: points so
    // far + the rest of his projection, with the single-game spread of his tier shrinking as the game runs.
    const qsd = qs => { const m = qs.reduce((a, b) => a + b, 0) / qs.length; return Math.sqrt(qs.reduce((a, b) => a + (b - m) ** 2, 0) / qs.length); };
    const evOf = {}, sdOf = {};
    let M = 0, V = 0;
    this.slots.forEach((slot, i) => {
      const p = starters[i], st = ls[p]?.st;
      let ev = 0, sd = 0;
      if (st === "locked") ev = ls[p].g?.fp || 0;
      else if (st === "live") {
        const g = ls[p].g, t = this.tip(p, g.date), frac = t ? Math.min(1, Math.max(0, (this.now - new Date(t)) / (150 * 60000))) : 0.5;
        // his final = points so far + the rest of his projection; a weak final can be passed on for his remaining
        // games, so the slot is worth E[max(final, W_rest)], not the final alone (Oct 29: live slots having bad games
        // were counted at their final only, which put the opponent at 364 and the win chance at 99%)
        const mu = this.b.gameMu(p, g.date), rem = (1 - frac) * mu * 0.95, Wr = cont[p]?.W || 0, Qp = this.qOf(p);
        let m1 = 0, m2 = 0;
        for (const r of Qp) { const v = Math.max(g.fp + rem * r, Wr); m1 += v; m2 += v * v; }
        ev = m1 / Qp.length; sd = Math.sqrt(Math.max(0, m2 / Qp.length - ev * ev));
      } else {
        const x = open.find(y => y.i === i);
        // (only while he still has games: with none left, his score counts whatever the manager does)
        if (x && opts.humanLocks && lockable[i] && cont[p]?.u.length) {
          // opponent: real managers don't lock like the engine. P(lock | score / his own continuation) from other
          // Lock-In leagues (app/league_study.py measures that same ratio); passing is worth the engine's bar
          const fp = lockable[i].fp, b = bars[i] ?? 0, own = cont[p]?.W || 0, pr = humanLockRate(opts.humanLocks, own ? fp / own : 9), sdP = cont[p]?.sd || 0;
          ev = pr * fp + (1 - pr) * b; sd = Math.sqrt((1 - pr) * sdP ** 2 + pr * (1 - pr) * (fp - b) ** 2);
        } else if (x && willLock.has(p)) ev = lockable[i].fp;
        else if (x) { const a = assignedTo[i]; ev = a ? Math.max(0, (val(x, a, false) ?? 0) + mainStreams.gain[x.i]) : 0; sd = a ? cont[a].sd : 0; }
      }
      evOf[i] = ev; sdOf[i] = sd; M += ev; V += sd * sd;
    });
    const Phi = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));
    const pWin = (m, v) => opts.opp ? Phi(this.b.winTemp * (m - opts.opp.mean) / Math.sqrt(v + opts.opp.var + 1)) : null;
    const mx = {};
    if (opts.opp) for (const x of open) {
      const g = lockable[x.i]; if (!g || !cont[x.p]?.u.length || forceCall(x)) continue;   // a what-if stays as you set it
      const base = M - evOf[x.i], baseV = V - sdOf[x.i] ** 2, bar = bars[x.i];
      const alt = altFor[x.i], passSd = alt && cont[alt] ? cont[alt].sd : cont[x.p].sd;
      const pL = pWin(base + g.fp, baseV), pP = pWin(base + bar, baseV + passSd ** 2);
      const evCall = willLock.has(x.p) ? "lock" : "pass", call = pL >= pP ? "lock" : "pass";
      mx[x.i] = { pLock: pL, pPass: pP, evCall, call, flipped: false };
      if (call !== evCall && Math.abs(pL - pP) >= 0.02) {
        mx[x.i].flipped = true;
        if (call === "lock") willLock.add(x.p); else willLock.delete(x.p);
      }
    }
    const outlook = { mean: M, var: V, sd: Math.sqrt(V), winProb: pWin(M, V), opp: opts.opp || null };

    // ---- 2) today's sequence per slot -------------------------------------------------------------
    // A slot can try several games in one day: if the first misses its keep-line, pass and slide in a
    // player whose game tips >= 2.5 h later. Each open slot starts with its assigned player's games;
    // unassigned players who play today are inserted where they add the most expected value.
    //   value(draws..., tail) folds from the end: V = q*E[max(X, V)] + (1-q)*V
    const fixed = new Set([...locked, ...willLock, ...liveNow]);
    const GAME_MS = GAME_MINUTES * 60000;
    const todayGame = p => { const g = cont[p]?.u[0]; return g && g.date === this.today && g.tip ? g : null; };
    const afterToday = p => { const u = (cont[p]?.u || []).filter(g => g.date > this.today); return u.length ? contValues(Q, u)[0] : 0; };
    const fold = (draws, tail) => {
      let V = tail; const keep = [];
      for (let k = draws.length - 1; k >= 0; k--) { keep[k] = V; const g = draws[k].g; V = g.q * expectedMax(g.Q || Q, g.mu, V) + (1 - g.q) * V; }
      return { V, keep };
    };
    // A slot whose game is in progress still has a same-day option: if his final is weak, pass and slide in a player
    // whose game tips 2.5 h+ after his did. Its first draw is the live game itself: points so far + the rest of his
    // projection, with the spread of the remaining part only.
    const liveDraw = p => {
      const g = ls[p].g, tip = this.tip(p, g.date); if (!tip) return null;
      const frac = Math.min(1, Math.max(0, (this.now - new Date(tip)) / GAME_MS)), rem = (1 - frac) * this.b.gameMu(p, g.date) * 0.95;
      const mu = g.fp + rem, Qp = this.qOf(p);
      return { date: g.date, tip, opp: this.tg[this.b.team(p)]?.[g.date]?.opp || "", q: 1, mu: Math.round(mu * 10) / 10, Q: mu > 0 ? Qp.map(r => (g.fp + rem * r) / mu) : Qp, live: true };
    };
    const openToday = this.slots.map((s, i) => ({ s, i, p: starters[i] }))
      .filter(x => !locked.has(x.p) && !willLock.has(x.p)).map((x, k) => ({ ...x, k }));
    // Today's starter for each slot is chosen on its own, not inherited from the week plan: a slot isn't tied to one
    // player in Lock-In, so anyone eligible can start today and the slot falls back to its rest-of-week options
    // (its player's later games + the bench games allocated to it) if he scores under the keep-line. Nov 2: Wendell
    // Carter Jr. (40 proj) sat while Day'Ron Sharpe (35) started at C, because Sharpe was C's player for the weekend.
    // Today's starters, fully dynamic (Nov 2): no player belongs to a slot. Every day of the week is its own
    // assignment - each player who plays that day can fill any open slot he's eligible for - and a slot's value is
    // the stopping value of the sequence of games it gets across the week. The schedule is improved one day at a
    // time (re-solving that day's assignment given the others) until it stops changing. Today's starters are day 1
    // of it; each slot's fallback (keep-line) is the rest of its own schedule; later-tip relief is added after.
    // (A player locked in one slot can't fill another later; the plan is re-made every minute, so that is handled
    // as it happens.)
    const todayCands = pool.filter(p => !willLock.has(p) && !liveNow.has(p) && todayGame(p));
    const plans = openToday.map(x => {
      if (liveNow.has(x.p)) { const g = liveDraw(x.p); return { x, a: x.p, draws: g ? [{ p: x.p, g }] : [], tail: afterToday(x.p), live: true }; }
      return { x, a: null, draws: [], tail: 0 };
    });
    const freePlans = plans.filter(pl => !pl.live);
    let oppCost = null;
    const dyn = pool.filter(p => !willLock.has(p) && !liveNow.has(p) && cont[p]?.u.length);
    const gameOn = {};                                                  // date -> [{p, g}]
    for (const p of dyn) for (const g of cont[p].u) if (g.date > this.today || (g.date === this.today && g.tip)) (gameOn[g.date] ||= []).push({ p, g });
    const later = Object.keys(gameOn).filter(d => d > this.today).sort();
    // The rest of the week (after today): each player's remaining games belong to ONE slot (a player locked in one slot
    // can't play in another later - a day-by-day plan that spread Luka's games over three slots counted him three
    // times, keep-line 107), bench players fill the days a slot's player doesn't play (each bench player in one slot).
    // Same joint assignment + gap filling as the lock bars. Returns per-slot value, total, and each slot's next game.
    const laterU = Object.fromEntries(dyn.map(p => [p, cont[p].u.filter(g => g.date > this.today)]));
    const laterW = Object.fromEntries(dyn.map(p => [p, laterU[p].length ? contStats(Q, laterU[p]).W[0] || 0 : 0]));
    const planLater = (without = null, skipSlot = -1) => {
      const ks = freePlans.map((pl, k) => k).filter(k => k !== skipSlot);
      const cols = dyn.filter(p => p !== without && laterU[p].length);
      const m = ks.map(k => cols.map(p => (fits(freePlans[k].x.s, this.b.pos(p)) ? laterW[p] : null)));
      const pick = ks.length && cols.length ? maxAssign(m) : [];
      const games = {}, Ws = freePlans.map(() => 0), used = new Set();
      ks.forEach((k, r) => {
        const c = pick[r], p = c >= 0 && c < cols.length && m[r][c] != null ? cols[c] : null;
        games[k] = p ? laterU[p].map(g => ({ p, g })) : []; Ws[k] = p ? laterW[p] : 0; if (p) used.add(p);
      });
      const byDay = list => { const o = {}; for (const x of list) if (!o[x.g.date] || x.g.mu * x.g.q > o[x.g.date].g.mu * o[x.g.date].g.q) o[x.g.date] = x; return Object.keys(o).sort().map(d => o[d]); };
      const idle = cols.filter(p => !used.has(p));
      for (;;) {
        let best = null;
        for (const p of idle) for (const k of ks) {
          if (!fits(freePlans[k].x.s, this.b.pos(p))) continue;
          const ds = byDay(games[k].concat(laterU[p].map(g => ({ p, g })))), w = contStats(Q, ds.map(x => x.g)).W[0] || 0, d = w - Ws[k];
          if (d > 1e-9 && (!best || d > best.d)) best = { p, k, ds, w, d };
        }
        if (!best) break;
        games[best.k] = best.ds; Ws[best.k] = best.w; idle.splice(idle.indexOf(best.p), 1);
      }
      for (const k of ks) games[k] = byDay(games[k]);
      return { games, Ws, total: Ws.reduce((x, y) => x + y, 0) };
    };
    if (freePlans.length) {
      const base = planLater();
      // Today: a player locked today can't fill any slot later, so his keep-line is the slot's fallback PLUS what the
      // rest of the week loses without him - measured by re-planning the week without him (others can cover).
      const cands = gameOn[this.today] || [];
      const M = cands.map(c => (laterU[c.p]?.length ? Math.max(0, base.total - planLater(c.p).total) : 0));
      oppCost = Object.fromEntries(cands.map((c, ci) => [c.p, M[ci]]));
      const keepB = opts.keepBonus ?? TODAY_KEEP, upW = opts.upsideW ?? TODAY_UPSIDE;
      const val = (k, ci) => { const T = base.Ws[k] + M[ci], g = cands[ci].g; return g.q * expectedMax(g.Q || Q, g.mu, T) + (1 - g.q) * T - T; };
      const m = freePlans.map((pl, k) => cands.map((c, ci) => {
        if (!fits(pl.x.s, this.b.pos(c.p))) return null;
        // Starting a player costs nothing in Lock-In (a game that doesn't beat his keep-line just isn't locked), so
        // today's starters are simply the best expected games today across every slot each player fits; the
        // opportunity cost only sets the keep-line. (Ranking by option value instead benched Luka and Durant for
        // ~0.2-point edges inside the model's error.) Ties: whoever is already in the slot.
        return cands[ci].g.mu * cands[ci].g.q + (c.p === pl.x.p ? keepB : 0) + upW * val(k, ci);
      }));
      this.lastToday = freePlans.map((pl, k) => [pl.x.s, Math.round(base.Ws[k] * 10) / 10, cands.map((c, ci) => m[k][ci] == null ? null : [this.b.name(c.p), Math.round(M[ci] * 10) / 10, Math.round(m[k][ci] * 100) / 100]).filter(Boolean)]);
      const todayPick = cands.length ? maxAssign(m) : [];
      freePlans.forEach((pl, k) => {
        const ci = todayPick[k], t = ci >= 0 && ci < cands.length && m[k][ci] != null ? cands[ci] : null;
        if (t) pl.draws = [{ p: t.p, g: t.g }];
        // keep-line: lock him iff his game beats what the rest of the week loses when this slot is done AND he's gone
        // (the week re-planned without both); fallback + opportunity cost counted his own later games twice (Luka: 130)
        pl.tail = t ? Math.max(base.Ws[k], base.total - planLater(t.p, k).total) : base.Ws[k];
        const nx = (base.games[k] || [])[0];
        pl.a = nx ? nx.p : null;                                         // who covers this slot next
        pl.next = nx || null;
      });
      var schedOut = base.games;
    }
    const sched = schedOut || {};
    this.lastSchedule = Object.fromEntries(Object.entries(sched).map(([k, list]) => [freePlans[k].x.s + k, list.map(x => `${x.g.date.slice(5)} ${this.b.name(x.p)}`)]));
    const allowed = () => true;                                         // relief: anyone free today
    const used = new Set([...plans.flatMap(pl => pl.draws.map(d => d.p)), ...willLock]);
    // relief: a later-tipping player added after the slot's starter (a lock of him also costs what his later games
    // are worth elsewhere: his own opportunity cost goes into the comparison)
    const insertBest = (pl, b, gb) => {
      if (!pl.draws.length) return null;                                // empty slots were filled by the assignment above
      const d = [...pl.draws, { p: b, g: gb }];
      for (let k = 1; k < d.length; k++) if (Date.parse(d[k].g.tip) < Date.parse(d[k - 1].g.tip) + GAME_MS) return null;
      const cost = (oppCost && oppCost[b]) || 0;
      const last = d.length - 1, Tb = pl.tail + cost, g = d[last].g;
      const vLast = g.q * expectedMax(g.Q || Q, g.mu, Tb) + (1 - g.q) * Tb - cost;   // value if he's the last draw
      const v = fold(d.slice(0, last), Math.max(pl.tail, vLast)).V;
      return { v, d };
    };
    for (;;) {
      let best = null;
      for (const b of pool) {
        if (used.has(b)) continue;
        const gb = todayGame(b); if (!gb) continue;
        for (const pl of plans) {
          if (!fits(pl.x.s, this.b.pos(b)) || !allowed(pl.x, b)) continue;
          const now = fold(pl.draws, pl.tail).V, ins = insertBest(pl, b, gb);
          if (ins && ins.v - now > 0.05 && (!best || ins.v - now > best.gain)) best = { pl, b, d: ins.d, gain: ins.v - now };
        }
      }
      if (!best) break;
      best.pl.draws = best.d; used.add(best.b);
    }
    const planByIdx = Object.fromEntries(plans.map(pl => [pl.x.i, pl]));
    const tipOf = g => g?.tip || null;
    const swapAfterOf = g => new Date(Date.parse(g.tip) + GAME_MS).toISOString();
    const nm = p => (p && p !== "0" ? this.b.name(p) : "(empty)");

    // ---- 3) one plan per slot: the lock call + today's sequence, rendered everywhere from this ------
    const slots = this.slots.map((slot, i) => {
      const p = starters[i], s = ls[p] || { st: "none" }, name = nm(p);
      const out = { slot, pid: p, name, status: this.b.status(p), today: null, later: null,
                    // for the side-by-side matchup view: the slot's state, the game it shows/holds, and what's left
                    st: s.st, game: s.g ? { date: s.g.date, fp: s.g.fp, opp: s.g.date ? this.tg[this.b.team(p)]?.[s.g.date]?.opp || "" : "" } : null,
                    lockSource: s.st === "locked" ? (s.source || (s.inferred ? "inferred" : "manual")) : null, kept: !!s.kept,
                    left: (cont[p]?.u || []).map(g => ({ date: g.date, opp: g.opp, mu: g.mu, q: g.q, tip: g.tip })) };
      if (s.st === "locked") return { ...out, action: "locked", score: s.g?.fp ?? null, inferred: !!s.inferred,
        detail: s.g ? `Locked ${s.g.fp.toFixed(1)} (${s.g.date})${s.inferred ? " — read from Sleeper's score; tap Not locked if that's wrong" : ""}.` : "Locked." };
      if (s.st === "live") {
        const lp = planByIdx[i];
        if (lp?.draws[1]) {
          const { V, keep } = fold(lp.draws, lp.tail), f = lp.draws[0], r = lp.draws[1];
          out.today = { pid: p, name, tip: f.g.tip, opp: f.g.opp, mu: f.g.mu, keepBar: r1(barScale * keep[0]), move: false, live: true, gain: r1(V - lp.tail), bestTime: null,
                        relief: { pid: r.p, name: nm(r.p), tip: r.g.tip, opp: r.g.opp, mu: r.g.mu, swapAfter: swapAfterOf(f.g), keepBar: r1(barScale * keep[1]) } };
          return { ...out, action: "live", score: s.g.fp,
            detail: `Game in progress: ${s.g.fp.toFixed(1)} so far (~${f.g.mu.toFixed(1)} projected final). After the final buzzer: lock if he ends at ${(barScale * keep[0]).toFixed(1)} or more; otherwise put ${nm(r.p)} in this slot before his ${r.g.opp ? `game vs ${r.g.opp}` : "game"} tips.` };
        }
        return { ...out, action: "live", score: s.g.fp, detail: `Game in progress: ${s.g.fp.toFixed(1)} so far. The lock call comes after the final buzzer.` };
      }

      // today's sequence for this slot (empty if the slot is being locked)
      const pl = planByIdx[i];
      if (pl && pl.draws.length) {
        const { V, keep } = fold(pl.draws, pl.tail), f = pl.draws[0];
        // the keep-line is the bar this game will face once it's final, so it carries the same calibration as the bars
        // (review 3, finding 3: with x0.90 the plan said "under 46.9, swap" before the game and "lock 43.5" after it)
        out.today = { pid: f.p, name: nm(f.p), tip: f.g.tip, opp: f.g.opp, mu: f.g.mu, keepBar: r1(barScale * keep[0]), move: f.p !== p,
                      gain: r1(V - pl.tail), bestTime: f.p !== p ? new Date(Date.parse(f.g.tip) - 40 * 60000).toISOString() : null };
        if (pl.draws[1]) { const r = pl.draws[1]; out.today.relief = { pid: r.p, name: nm(r.p), tip: r.g.tip, opp: r.g.opp, mu: r.g.mu, swapAfter: swapAfterOf(f.g), keepBar: r1(barScale * keep[1]) }; }
      } else if (pl?.a && (pl.next?.g || cont[pl.a]?.u[0])) {
        const g = pl.next?.g || cont[pl.a].u[0];
        out.later = { pid: pl.a, name: nm(pl.a), date: g.date, tip: g.tip, opp: g.opp, mu: g.mu, move: pl.a !== p };
      }
      const next = cont[p]?.u[0] || null;
      const deadline = next ? { date: next.date, tip: next.tip } : null;
      const planTxt = out.today ? (out.today.move ? ` Today: start ${out.today.name} here (${out.today.opp}, ${out.today.mu.toFixed(1)} proj).` : "")
                    : out.later?.move ? ` Next: ${out.later.name} covers this slot (${day3(out.later.date)}).` : "";

      if (lockable[i]) {
        const sc = lockable[i].fp, bar = bars[i], m = mx[i];
        const range = cont[p]?.u[0] ? ` Waiting: ~${bar.toFixed(1)} expected (his next game ${range80(cont[p].u[0].Q || Q, cont[p].u[0].mu).join("–")}).` : "";
        const decided = m && Math.max(m.pLock, m.pPass) < 0.02 || m && Math.min(m.pLock, m.pPass) > 0.98;
        const wp = !m ? "" : decided ? " (Matchup looks decided, so this call maximizes points.)" : ` Win chance: lock ${Math.round(m.pLock * 100)}% · wait ${Math.round(m.pPass * 100)}%.`;
        const sur = surety[i] || { pBeat: 0 }, fx = force[p] === "lock" || force[p] === "pass" ? force[p] : null;
        const base = { ...out, score: sc, bar: r1(bar), yourBar: r1(bar * (1 + bias)), gameDate: lockable[i].date, deadline, matchup: m || null,
                       pWaitBeats: sur.pBeat, whatIf: fx };
        const lockIt = willLock.has(p);
        if (fx) return { ...base, action: fx === "lock" ? "lock" : "pass", detail: fx === "lock"
          ? `What-if: you lock ${sc.toFixed(1)}. The rest of the plan below assumes this slot is done.`
          : `What-if: you pass on ${sc.toFixed(1)}. Waiting ends higher in ${Math.round(sur.pBeat * 100)}% of simulations; the plan below shows who fills this slot instead.${planTxt}` };
        if (s.st === "confirm" && lockIt)
          return { ...base, action: "confirm", detail: `Was he in your starting lineup when his ${lockable[i].date} game (${sc.toFixed(1)}) tipped? If yes, lock it.${wp}` };
        if (lockIt) {
          if (!deadline) return { ...base, action: "keep", detail: `${sc.toFixed(1)} counts automatically: he has no games left and nothing else beats it.` };
          if (m?.flipped) return { ...base, action: "lock", detail: `Matchup call — lock the safe ${sc.toFixed(1)}: you're projected ahead, so protecting the floor raises your win chance (${Math.round(m.pPass * 100)}% → ${Math.round(m.pLock * 100)}%), even though waiting averages ${bar.toFixed(1)}.` };
          return { ...base, action: "lock", detail: `${sc.toFixed(1)} beats the best alternative for this slot (${bar.toFixed(1)} expected${bias ? `, ${(bar * (1 + bias)).toFixed(1)} with your lock style` : ""}). Lock before ${day3(deadline.date)}'s tip.${wp}` };
        }
        if (m?.flipped) return { ...base, action: "pass", detail: `Matchup call — wait for upside: you're projected behind, so passing on ${sc.toFixed(1)} raises your win chance (${Math.round(m.pLock * 100)}% → ${Math.round(m.pPass * 100)}%).${planTxt}` };
        return { ...base, action: "pass", detail: `Don't lock: ${sc.toFixed(1)} is under ${bias ? `${(bar * (1 + bias)).toFixed(1)} (your lock style; ${bar.toFixed(1)} expected by waiting)` : `${bar.toFixed(1)}, what this slot is expected to get by waiting`}.${planTxt}${wp}` };
      }
      const gone = s.wiped ? ` His ${s.wiped.fp.toFixed(1)} from ${day3(s.wiped.date)} is gone: he sat a later game in your lineup and Sleeper reset the slot to 0.` : "";
      if (!out.today && !out.later) return { ...out, action: "fallback-risk", detail: "Nobody eligible has a game left and nothing is locked: this slot scores its player's last game of the week." + gone };
      const g = out.today || out.later;
      const note = (s.st === "bench" ? ` His ${s.g.fp.toFixed(1)} from ${day3(s.g.date)} wasn't played from your lineup, so it can't be locked.`
                  : s.st === "moved" ? ` His ${s.g.fp.toFixed(1)} from ${day3(s.g.date)} can't be locked: he was moved to the bench after it began.` : "") + gone;
      return { ...out, action: "start", deadline,
        detail: out.today ? (out.today.move ? `Start ${out.today.name} here today (${out.today.opp}, ${out.today.mu.toFixed(1)} proj).${note}`
                                            : (pl.draws[0].g.q ?? 1) < 0.05 ? `Ruled out today vs ${g.opp}: this slot scores nothing tonight, and nobody better is free to fill it today.${note}`
                                            : `Plays today vs ${g.opp}: ${g.mu.toFixed(1)} projected (${range80(g.Q || Q, g.mu).join("–")}).${note}`)
                          : `${out.later.move ? `Put ${out.later.name} here` : `${name} plays next`} ${day3(out.later.date)} vs ${out.later.opp}.${note}` };
    });

    // ---- 4) the time-ordered action list (top summary + phone alerts read this) ----------------------
    const actions = [];
    for (const x of slots) {
      if (x.action === "lock") actions.push({ kind: "lock", slot: x.slot, pid: x.pid, by: x.deadline.tip, t: x.deadline.tip,
        text: `Lock ${x.name} (${x.slot}) — ${x.score.toFixed(1)}` });
      if (x.action === "confirm") actions.push({ kind: "confirm", slot: x.slot, pid: x.pid, by: x.deadline?.tip, t: x.deadline?.tip || "",
        text: `Check ${x.name} (${x.slot}): was he starting on ${x.gameDate}? If yes, lock ${x.score.toFixed(1)}` });
      if (x.action === "fallback-risk") actions.push({ kind: "fallback", slot: x.slot, pid: x.pid, t: "", text: `${x.slot}: ${x.detail}` });
      if (x.action === "pass") actions.push({ kind: "pass", slot: x.slot, pid: x.pid, by: x.deadline?.tip, t: x.deadline?.tip || x.today?.tip || "",
        text: `Don't lock ${x.name}'s ${x.score.toFixed(1)} (${x.slot})` });
      const td = x.today;
      if (td?.move) actions.push({ kind: "move", slot: x.slot, pid: td.pid, by: td.tip, t: td.bestTime, best: td.bestTime,
        text: `Start ${td.name} at ${x.slot}${x.pid && x.pid !== "0" ? ` (bench ${x.name})` : ""}` });
      if (td?.relief) actions.push({ kind: "relief", slot: x.slot, pid: td.relief.pid, from: td.relief.swapAfter, by: td.relief.tip, t: td.relief.swapAfter,
        text: `If ${td.name} scores under ${td.keepBar.toFixed(1)}, swap ${td.relief.name} into ${x.slot}` });
      if (!td && x.later?.move && x.later.tip) actions.push({ kind: "later", slot: x.slot, pid: x.later.pid, by: x.later.tip, t: x.later.tip,
        text: `Put ${x.later.name} at ${x.slot} before ${day3(x.later.date)}'s game` });
    }
    // order by hard deadline (the tip that closes the decision); relief swaps sort by when they open
    const key = a => (a.kind === "relief" ? a.from : a.by) || a.t || "9";
    actions.sort((a, b) => String(key(a)).localeCompare(String(key(b))));

    // compatibility views
    const lineup = slots.filter(x => x.today).map(x => ({ slot: x.slot, pid: x.today.pid, name: x.today.name, current: x.pid, currentName: x.name,
      move: x.today.move, tip: x.today.tip, opp: x.today.opp, mu: x.today.mu, keepBar: x.today.keepBar, relief: x.today.relief || null,
      bestTime: x.today.bestTime, changeBy: x.today.move ? x.today.tip : null, gain: x.today.gain }));
    void tipOf;

    const grid = players.map(p => {
      const t = this.b.team(p), pl = Object.fromEntries(this.played(p).map(g => [g.date, g.fp]));
      const lv = Object.fromEntries(this.livePlayed(p).map(g => [g.date, g.fp]));
      const cells = this.days.map(d => {
        const info = this.tg[t]?.[d]; if (!info) return null;
        if (d in pl) return { kind: "played", fp: r1(pl[d]), opp: info.opp, started: this.elig(p, d) };
        if (d in lv || this.tipped(p, d)) return { kind: "live", opp: info.opp, fp: d in lv ? r1(lv[d]) : null };
        return { kind: "upcoming", mu: this.b.gameMu(p, d), opp: info.opp, tip: this.tips[`${d}|${t}`] };
      });
      return { pid: p, name: this.b.name(p), team: t, pos: this.b.pos(p).join("/"), status: this.b.status(p),
               locked: locked.has(p), starter: starters.includes(p), cells, left: cells.filter(c => c?.kind === "upcoming").length };
    }).sort((a, b) => this.b.baseline(b.pid) - this.b.baseline(a.pid));

    const idle = pool.filter(p => !used.has(p) && todayGame(p)).map(p => ({ pid: p, name: this.b.name(p) }));
    for (const x of slots) { const i = this.slots.indexOf(x.slot) >= 0 ? slots.indexOf(x) : -1; x.ev = r1(evOf[i] || 0); x.sd = r1(sdOf[i] || 0); }
    return { slots, actions, lineup, idle, grid, days: this.days, unlocked: open.length - willLock.size, expectedTotal: r1(main.total + mainStreams.total), outlook,
             lockBias: bias, barScale, forced: Object.keys(force).length ? force : null };
  }

  // expected locked points from the open slots for the rest of THIS week if the roster were `players`
  // (same joint assignment as build(), without the lock-bar detail). Locked/live slots stay as they are.
  // Expected points the open slots still add this week with this roster (locked/live slots are constant and left out).
  // For trades (Sleeper: "You can only earn points for games after the trade. Previous points stay with the original
  // team"): a locked slot stays locked whoever holds the player now; opts.from = the date the trade goes through (null =
  // now): players coming in count only games from then on, opts.outgoing = players leaving, who count only games
  // before then. A starter leaving with a score in hand can be locked first and then traded, so his slot keeps it.
  // opts.reserve = who is on IR in this roster (default: as Sleeper has it now). Nov 29: an IR player being activated
  // must count, or every "bring him back" option read as only what the dropped player took away this week.
  weekTotal(players, { from = null, outgoing = [], reserve: onIR = null } = {}) {
    const starters = this.matchup.starters || [], have = new Set(players), mine = new Set(this.roster.players || []);
    const out = new Set(outgoing.filter(p => !have.has(p)));
    this._ls ||= {}; this._W ||= {};
    const ls = p => (this._ls[p] ||= this.lockState(p));
    const fixed = new Set(starters.filter(p => p && p !== "0" && (ls(p).st === "locked" || ((have.has(p) || out.has(p)) && ls(p).st === "live"))));
    const open = this.slots.map((s, i) => ({ s, i, p: starters[i] })).filter(x => !fixed.has(x.p));
    const reserve = new Set(onIR || this.roster.reserve || []);
    const pool = players.filter(p => !fixed.has(p) && !reserve.has(p)).concat([...out].filter(p => !fixed.has(p) && !reserve.has(p)));
    const kind = p => (out.has(p) ? "out" : from && !mine.has(p) ? "in" : "all");
    const W = p => {
      const k = kind(p), key = `${p}|${k}|${from}`;
      if (this._W[key] != null) return this._W[key];
      const u = this.upcoming(p).filter(g => k === "all" || (k === "in" ? g.date >= from : from != null && g.date < from));
      return (this._W[key] = u.length ? contValues(this.Q, u)[0] || 0 : 0);
    };
    const m = open.map(x => pool.map(p => {
      if (!fits(x.s, this.b.pos(p))) return null;
      const st = p === x.p ? ls(p).st : null;
      return (st === "open" || st === "confirm") && ls(p).g ? Math.max(ls(p).g.fp, W(p)) : W(p);
    }));
    let total = 0;
    maxAssign(m).forEach((c, r) => { if (c >= 0 && c < pool.length && m[r][c] != null) total += m[r][c]; });
    return total;
  }

  waivers(trending, limit = 30) {
    const Q = this.Q, trend = Object.fromEntries((trending || []).map(t => [t.player_id, t.count]));
    const mine = this.roster.players || [];
    const worst = Math.min(...mine.map(p => this.b.baseline(p)));
    const out = [];
    for (const [pid, m] of Object.entries(this.b.meta)) {
      if (this.rostered.has(pid) || !m.team || OUT.has(m.status)) continue;
      const u = this.upcoming(pid);
      const hasProj = u.some(g => this.b.proj[`${pid}|${g.date}`]);
      if (!(this.b.games[pid] || []).length && !hasProj) continue;
      const base = this.b.baseline(pid); if (base < 15) continue;
      const recent = (this.b.games[pid] || []).slice(-3).map(g => g.fp);
      const r = { pid, name: m.name, team: m.team, pos: (m.pos || []).join("/"), status: m.status || null,
                  fpg: Math.round(base * 10) / 10, over: Math.round((base - worst) * 10) / 10, left: u.length,
                  week: Math.round((u.length ? contValues(Q, u)[0] : 0) * 10) / 10, recent, trend: trend[pid] || 0 };
      r.bid = r.over <= 0 ? 0 : Math.min(40, Math.round(1 + r.over * 0.8 + Math.min(r.trend, 20000) / 4000));
      out.push(r);
    }
    out.sort((a, b) => (b.over > 0) - (a.over > 0) || (b.fpg + 0.15 * b.week) - (a.fpg + 0.15 * a.week));
    return { list: out.slice(0, limit), worst: Math.round(worst * 10) / 10 };
  }
}

// ---------- roster value: trades and waiver pickups ----------
// A player's value = locked points per week: baseline x (best-of-~3.5-games gain, larger for streaky
// players) x ~86% availability. A team's value = best positional fill of the 10 slots + a little for
// bench depth (more lock options). Used for both trade grading and add/drop suggestions.
// ---------- player & team value (waivers, trades) ------------------------------------------------
// "Market" value: roughly how other managers see a player (per-game production, a bit extra for upside).
// Used only for the realism check on trade offers, never to decide what helps YOUR team.
export function playerValue(book, pid) {
  const g = book.done ? book.done(pid) : (book.games[pid] || []), base = book.baseline(pid);
  let cv = 0.3;
  if (g.length >= 5) {
    const m = g.reduce((a, x) => a + x.fp, 0) / g.length;
    const sd = Math.sqrt(g.reduce((a, x) => a + (x.fp - m) ** 2, 0) / g.length);
    cv = Math.min(0.5, Math.max(0.15, sd / Math.max(m, 1)));
  }
  const out = ["Out", "IR", "Suspended"].includes(book.status(pid)) ? 0.6 : 1;
  return base * (1 + 0.7 * cv) * 0.86 * out;
}

// What a roster is actually worth in Lock-In: for every remaining week, each player's lock-in value of THAT
// week's games (more games = more chances to lock a big one; his own volatility tier), then the best way to
// fill the starting slots. Future weeks are discounted 3%/week (rosters, roles and health change).
// Missing roster spots are filled with the best free agent, so a 2-for-1 gets credit for the open spot.
const NEAR = 4;   // weeks solved one by one in team valuation
export class Valuer {
  constructor({ book, schedule, Q, rosterPositions, week, freeAgents = [], today, settings = {} }) {
    Object.assign(this, { b: book, week, today: today || "0000-00-00", Q: Array.isArray(Q) ? Q : Q.quantiles, QT: Array.isArray(Q) ? null : Q.tiers });
    this.slots = rosterPositions.filter(s => s !== "BN" && s !== "IR");
    this.size = rosterPositions.filter(s => s !== "IR").length;
    this.tg = teamGames(schedule);
    // horizon: through the championship week (league settings), playoff weeks counted fully - they decide the
    // title; regular-season weeks discounted 3%/week for roster and role churn
    const p0 = settings.playoff_week_start, rounds = Math.ceil(Math.log2(Math.max(2, settings.playoff_teams || 2)));
    const last = p0 ? p0 + rounds - 1 : Infinity;
    this.deadline = settings.trade_deadline || Infinity;
    const weeks = [...new Set(schedule.filter(g => g.week > week && g.week <= last).map(g => g.week))].sort((a, b) => a - b);
    this.weeks = weeks.map((w, i) => ({ w, days: weekDays(schedule, w), disc: p0 && w >= p0 ? 1 : 0.97 ** i }));
    this.discSum = this.weeks.reduce((a, x) => a + x.disc, 0) || 1;
    this.fa = freeAgents; this.memo = new Map();
  }
  // discounted sum over remaining weeks of the player's lock-in value; .perWeek for display
  // per-week lock-in value (undiscounted) for each remaining week: [w0, w1, ...]
  // L (Nov 29, waivers and IR): the lock line. Only the part of his week above L counts: E[max(what the slot keeps, L)] - L.
  // Ryan: "I would value waiver adds with higher boom value per game than ones that are consistent for many games at
  // like amounts that I don't want to lock." On a deep roster a slot almost always has a game near L from someone, so a
  // steady 28 adds little and a 28 who sometimes scores 55 adds a lot (tools/waiver_study.mjs). L = 0: plain lock-in value.
  // k: his projections scaled by k (lineSE below)
  weekly(p, L = 0, k = 1) {
    const key = L || k !== 1 ? `${p}|${L}|${k}` : p;
    if (this.memo.has(key)) return this.memo.get(key);
    const t = this.b.team(p), base = this.b.baseline(p), Qp = volQ(tierQ(this.QT, base, this.Q), this.b.vol?.[p]);
    const all = Object.keys(this.tg[t] || {}).sort(), ahead = all.filter(d => d >= this.today);
    const out = this.weeks.map(({ days }) => {
      const games = all.filter(d => days.includes(d)).map(d => {
        const prev = new Date(d + "T12:00:00Z"); prev.setUTCDate(prev.getUTCDate() - 1);
        const q = this.b.playProb(p, null, all.includes(prev.toISOString().slice(0, 10)), d, ahead.indexOf(d));
        // usage: teammates out in the next 4 weeks; upside bucket: absences' effect on the mean and the range
        return { mu: k * base * this.b.usageF(p, d) * this.b.situM(p, d), q, Q: this.b.situQ(p, d, Qp) };
      });
      return games.length ? (L ? contValues(this.Q, games, L)[0] - L : contValues(this.Q, games)[0]) : 0;
    });
    this.memo.set(key, out);
    return out;
  }
  ros(p, L = 0) { return this.weekly(p, L).reduce((a, v, i) => a + this.weeks[i].disc * v, 0); }
  // value of the far weeks only (aggregated), used after the near weeks are solved one by one
  far(p, L = 0) { return this.weekly(p, L).reduce((a, v, i) => a + (i >= NEAR ? this.weeks[i].disc * v : 0), 0); }
  perWeek(p, L = 0) { return this.ros(p, L) / this.discSum; }
  // The lock line for a roster (Nov 29): the per-game average of its Nth-best player, N = the number of starting slots.
  // A game below it is rarely the one a slot ends up keeping. tools/waiver_study.mjs (Ryan's roster, 300 simulated weeks
  // x 3 seeds, the real engine playing each week): ranking adds by value above this line agreed with the engine's own
  // results better than plain lock-in value (rank correlation 0.52/0.59/0.80 -> 0.61/0.71/0.85; clearly separated
  // pairs ordered right 105 of 118 -> 113 of 118); lines from 0.8x to 1.2x the median starter's average did about the same.
  // Real games (tools/waiver_backtest.mjs, 2021-25, 340 league-weeks): top add +20.0 pts/week vs +19.1 plain (CI of the
  // gap -1.8 to -0.1), no tested model clearly better; the two agree 92% of the time (SYSTEM.md section 8).
  lockLine(players) {
    const b = players.map(p => this.b.baseline(p)).filter(x => x > 0).sort((a, c) => c - a);
    return b.length >= this.slots.length ? Math.round(b[this.slots.length - 1] * 10) / 10 : 0;
  }
  // projection uncertainty in the same units as value above the line: how much his per-week value above L moves if his
  // average is off by its standard error se (FP/G). With L = 0 that is about se itself; above a line it is smaller for a
  // player whose games rarely clear it, so the "gain above what we don't know" test (selectAdds) stays like for like.
  lineSE(p, L, se) {
    const base = this.b.baseline(p);
    if (!L || !base || !se) return se || 0;
    const v = k => this.weekly(p, L, k).reduce((a, x, i) => a + this.weeks[i].disc * x, 0) / this.discSum;
    return v(1 + se / base) - v(1);
  }
  topFA() { return (this._fa ||= [...this.fa].sort((a, b) => this.ros(b) - this.ros(a))); }
  // replacement level: what any manager can pick up today (5th-best free agent's per-week value)
  repl() { const f = this.topFA(); return this._repl ??= (f.length ? this.perWeek(f[Math.min(4, f.length - 1)]) : 0); }
  // trade value as managers see it: only value ABOVE replacement counts, and stars are worth more than the sum of
  // parts (convex), because a roster spot and a starting slot can only hold one player
  tradeValue(p) { return Math.max(0, this.perWeek(p) - this.repl()) ** 1.5; }
  // best lineup over the rest of the season, in points per week
  // withFA: the team may also use the best free agents (anyone below waiver level is replaceable for free).
  // Trades MUST be judged this way: otherwise receiving two replacement-level bodies looks like a gain for a team
  // with weak starters, when it could fill those holes from waivers without giving anything up.
  team(players, withFA = false, L = 0) { return this.lineup(players, withFA, L).value; }
  // Best lineups: each of the next NEAR weeks is solved on its own (so short injuries, light schedules and depth
  // show up as real needs: a team missing a starter for two weeks values a replacement more), the rest of the
  // season as one block. Returns value per week plus the season-long slot assignment (for "fit" notes).
  lineup(players, withFA = false, L = 0) {
    let ps = [...new Set(players)];
    const have = new Set(ps), fas = this.topFA().filter(p => !have.has(p));
    if (withFA) ps = ps.concat(fas.slice(0, 8));
    else if (ps.length < this.size) ps = ps.concat(fas.slice(0, this.size - ps.length));
    const solve = val => {
      const m = this.slots.map(s => ps.map(p => (fits(s, this.b.pos(p)) ? val(p) : null)));
      const pick = maxAssign(m); let total = 0; const by = {};
      pick.forEach((c, r) => { if (c >= 0 && m[r][c] != null) { total += m[r][c]; by[r] = ps[c]; } });
      return { total, by };
    };
    let total = 0;
    for (let i = 0; i < Math.min(NEAR, this.weeks.length); i++) total += this.weeks[i].disc * solve(p => this.weekly(p, L)[i]).total;
    const farSol = solve(p => this.far(p, L));
    total += farSol.total;
    const used = new Set(Object.values(farSol.by));
    // bench: injury cover and same-day relief are worth something, a little
    const bench = ps.filter(p => !used.has(p)).map(p => this.ros(p, L)).sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
    return { value: (total + 0.1 * bench) / this.discSum, slots: this.slots.map((s, r) => ({ slot: s, pid: farSol.by[r] || null })) };
  }
  // what a trade changes in a team's regular lineup: [{slot, out, in}], for "why it helps them" notes
  fit(before, after) {
    const a = this.lineup(before, true).slots, b = this.lineup(after, true).slots, inA = new Set(a.map(x => x.pid));
    const added = b.filter(x => x.pid && !inA.has(x.pid));
    const gone = new Set(b.map(x => x.pid)), dropped = a.filter(x => x.pid && !gone.has(x.pid));
    return added.map((x, i) => ({ slot: x.slot, in: x.pid, out: dropped[i]?.pid || null,
      gain: Math.round((this.perWeek(x.pid) - (dropped[i] ? this.perWeek(dropped[i].pid) : this.repl())) * 10) / 10 }));
  }
}

const swapIn = (roster, out, inn) => roster.filter(p => !out.includes(p)).concat(inn);

// IR (Sleeper allows only players listed Out/IR/Suspended there; a healthy player left on IR blocks adds and trades).
// For each IR player who is healthy again: every way to bring him back - drop each active player in turn (or nobody,
// with an open roster spot), valued like a waiver move (this week's expected locked points + rest-of-season value) -
// against simply releasing him, which is one of the options (Nov 29, Ryan: "also consider dropping that player himself
// if no one else is less valuable than him"; test_nov29_ir_release.mjs). If he is the least valuable of everyone who
// could go, activating him for X is the same move as adding him for X, so it has to pass the waiver test
// (selectAdds: 2+ points this week without losing value after, or a per-week gain above the projections' noise).
// Also: an active player who is Out while an IR spot is open can go to IR for free (a roster spot opens up).
export function irMoves(wp, valuer, mine, rosterPositions, protect = new Set()) {
  const reserve = mine.reserve || [], active = (mine.players || []).filter(p => !reserve.includes(p));
  const status = p => wp.b.status(p), name = p => wp.b.name(p), r1 = v => Math.round(v * 10) / 10;
  const out = { activate: [], toIR: [] };
  // rest of season above the lock line, like a waiver add (activating him for X is adding him for X)
  const L = valuer.lockLine(active), baseWeek = wp.weekTotal(active), baseRos = valuer.team(active, false, L);
  for (const r of reserve) {
    if (OUT.has(status(r))) continue;                                   // still IR-eligible: nothing to do
    const onIR = reserve.filter(x => x !== r), own = r1(valuer.perWeek(r));
    const opt = d => {
      const roster = d ? swapIn(active, [d], [r]) : [...active, r];
      const week = wp.weekTotal(roster, { reserve: onIR }) - baseWeek, perWeek = valuer.team(roster, false, L) - baseRos;
      return { drop: d, dropName: d ? name(d) : null, gain: r1(week + perWeek * valuer.discSum), weekGain: r1(week), rosGain: r1(perWeek),
               noise: r1(Math.hypot(valuer.lineSE(r, L, projSE(wp, r)), d ? valuer.lineSE(d, L, projSE(wp, d)) : 0)), protected: !!d && protect.has(d), value: d ? r1(valuer.perWeek(d)) : 0 };
    };
    // an open roster spot: he comes back without anyone leaving
    const opts = (active.length < valuer.size ? [opt(null)] : []).concat(active.map(opt));
    opts.push({ drop: r, dropName: name(r), release: true, gain: 0, weekGain: 0, rosGain: 0, noise: 0, protected: false, value: own });
    // ties (players outside the best lineup change nothing): drop the one worth least on his own
    opts.sort((a, b) => (Math.abs(b.gain - a.gain) > 0.05 ? b.gain - a.gain : a.value - b.value));
    const free = opts.filter(o => !o.protected && !o.release && o.drop);
    // nobody who could go is worth less than him - by rest-of-season value AND by market value (talent and history:
    // baseline x spread, playerValue; it doesn't read the play-chance model). Dec 18 (Ryan, Duren: "Why is it telling me
    // to drop Jalen Duren"): a returning starter's rest-of-season value was cut to 30.9 by a play-chance bug (his injury
    // absence read as a benching, test_dec18_injury_return.py) while his market value was 43.5, above five players who
    // could go. Releasing a player for nothing can't be undone, so one wrong input mustn't be enough to call for it.
    const mkt = p => playerValue(wp.b, p), ownMkt = mkt(r);
    for (const o of opts) o.market = r1(mkt(o.drop));
    const least = free.every(o => o.value >= own && o.market >= r1(ownMkt));
    const edge = o => !o.drop || (o.weekGain >= 2 && o.rosGain >= 0) || o.rosGain >= o.noise;
    const self = opts.find(o => o.release);
    let best = opts.find(o => !o.protected && (o.release || o.gain > 0)) || self;
    if (!best.release && least && !edge(best)) best = self;
    out.activate.push({ pid: r, name: name(r), status: status(r) || "healthy", perWeek: own,
      call: best.release ? "release" : "activate", best, options: opts });
  }
  const irSpots = rosterPositions.filter(s => s === "IR").length - reserve.length;
  if (irSpots > 0) for (const p of active) if (OUT.has(status(p)) && !protect.has(p))
    out.toIR.push({ pid: p, name: name(p), status: status(p) });
  return out;
}
export const teamValue = (valuer, players) => valuer.team(players);

// ---- trades, valued in expected wins -----------------------------------------------------------------------------
// One point of ONE week's score is worth WINS_PER_SCORE / S wins, S = a typical team's weekly score. Measured (Nov 15):
// final margins of 1,155 Lock-In matchups in 72 other leagues (weeks 1-3) have density 2.2 at a tie per unit of a
// team's weekly score, i.e. 0.022 wins per 1% of S (0.020-0.024 across band widths 2-6%). This puts this week's win
// chance and points per week for the rest of the season in one unit.
export const WINS_PER_SCORE = 2.2;
const PhiN = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));

// ctx (optional; without it, trades are judged on the rest of the season only):
//   ctx.weekOf[roster_id] = { wp, mean, var, opp }   each team's WeekPlan, its outlook, and its opponent's roster_id
//   ctx.from = date the trade would go through (league trade review period; null = right away)
//   ctx.S = typical weekly team score (league units)
// A deal is offered when it adds wins for us (this week + rest of season) and doesn't cost the partner wins by the
// same model, and he gets back at least ~90% of the market value he gives (names/market drive acceptance).
export function tradeIdeas(valuer, book, mine, others, limit = 15, ctx = null) {
  if (valuer.week > valuer.deadline) return [];             // past the league's trade deadline
  const T = ps => ps.reduce((a, p) => a + valuer.tradeValue(p), 0);
  // ctx.wps: wins per unit of weekly score learned from other leagues' final margins (app/train_models.py WinsPerPoint)
  const S = ctx?.S || 500, wpp = (ctx?.wps || WINS_PER_SCORE) / S, ros = d => d * valuer.discSum * wpp;
  const myB = valuer.team(mine.players, true), ideas = [];
  const wk = ctx?.weekOf || {}, me = wk[mine.roster_id];
  const base = {};                                           // this week's expected total of the open slots, per team
  const wt = (rid, players, outgoing) => {
    const t = wk[rid]; if (!t) return 0;
    return t.wp.weekTotal(players, { from: ctx.from, outgoing });
  };
  const pWin = (rid, dSelf = 0, dOpp = 0) => {               // win chance this week after a change in expected points
    const t = wk[rid], o = t && wk[t.opp]; if (!t || !o) return null;
    return PhiN((book.winTemp || 1) * (t.mean + dSelf - o.mean - dOpp) / Math.sqrt(t.var + o.var + 1));
  };
  for (const r of [mine, ...others]) if (wk[r.roster_id]) base[r.roster_id] = wt(r.roster_id, r.players, []);
  // pools for 2- and 3-player sides: the 10 players on each side worth most to a trade (market value), plus anyone
  // with games left this week whose value is mostly this week
  const pool = (ps, n = 10) => [...ps].sort((a, b) => valuer.tradeValue(b) - valuer.tradeValue(a)).slice(0, n);
  const combos = (ps, k) => k === 1 ? ps.map(p => [p]) : ps.flatMap((p, i) => combos(ps.slice(i + 1), k - 1).map(c => [p, ...c]));
  const mp = mine.players;
  const fitRoster = (roster, reserve = [], keep = []) => {
    const ir = new Set(reserve || []), k = new Set(keep), dropped = [];
    let out = roster;
    while (out.filter(p => !ir.has(p)).length > valuer.size) {
      const d = out.filter(p => !ir.has(p) && !k.has(p)).sort((a, b) => valuer.ros(a) - valuer.ros(b))[0];
      if (!d) break;
      out = out.filter(p => p !== d); dropped.push(d);
    }
    return { roster: out, dropped };
  };
  for (const r of others) {
    const tp = r.players, tb = valuer.team(tp, true), partner = r.roster_id;
    const myP = pool(mp), thP = pool(tp);
    const sides = (all, top) => [1, 2, 3].flatMap(k => combos(k === 1 ? all : top, k));
    const G = sides(mp, myP), R = sides(tp, thP);
    const TG = new Map(G.map(g => [g.join(), T(g)])), TR = new Map(R.map(g => [g.join(), T(g)]));
    for (const give of G) for (const get of R) {
      if (give.length + get.length > 5) continue;           // 3-for-3 is rarely accepted and slow to search
      // market realism first (cheap): they must get back >= 90% of what they give
      const tg = TG.get(give.join()), tt = TR.get(get.join());
      if (tt === 0 || tg < 0.9 * tt) continue;
      // a team that ends up over the roster limit drops its least valuable player (not one it just received)
      const { roster: myNew, dropped: myDrop } = fitRoster(swapIn(mp, give, get), mine.reserve, get);
      const { roster: thNew, dropped: thDrop } = fitRoster(swapIn(tp, get, give), r.reserve, give);
      const dm = valuer.team(myNew, true) - myB;
      // this week: expected points the open slots gain or lose, as a change in win chance
      let wMe = 0, wThem = 0, myWeek = 0, theirWeek = 0;
      if (me && wk[partner]) {
        // players leaving (traded, or dropped to make room) are still there until the trade goes through
        myWeek = wt(mine.roster_id, myNew, [...give, ...myDrop]) - base[mine.roster_id];
        theirWeek = wt(partner, thNew, [...get, ...thDrop]) - base[partner];
        const p0 = pWin(mine.roster_id), q0 = pWin(partner);
        const vsMe = me.opp === partner;                     // trading with this week's opponent: one change moves both
        if (p0 != null) wMe = pWin(mine.roster_id, myWeek, vsMe ? theirWeek : 0) - p0;
        if (q0 != null) wThem = pWin(partner, theirWeek, vsMe ? myWeek : 0) - q0;
      }
      const winsMe = ros(dm) + wMe;
      if (winsMe < 0.035) continue;                          // ~0.5 pts/week for the rest of the season: below that it's noise
      const dt = valuer.team(thNew, true) - tb, winsThem = ros(dt) + wThem;
      if (winsThem < 0) continue;
      ideas.push({ give, get, myDrop, thDrop, dm, dt, myWeek, theirWeek, winsMe, winsThem, winsWeekMe: wMe, winsWeekThem: wThem,
        winsRosMe: ros(dm), winsRosThem: ros(dt), marketGive: tg, marketGet: tt, roster_id: partner, owner_id: r.owner_id, tp,
        theirP: pWin(partner) });
    }
  }
  // best for us, but deals that also help them rank higher (lopsided offers just get declined)
  ideas.sort((x, y) => (y.winsMe + 0.5 * y.winsThem) - (x.winsMe + 0.5 * x.winsThem));
  const per = {}, team = {}, shape = {}, gave = {}, out = [];
  for (const x of ideas) {
    const k = x.get.join(), g = [...x.give].sort().join(), sh = `${x.roster_id}|${x.give.length}x${x.get.length}`;
    // variety: the same target, partner, shape, or set of our players at most a couple of times
    if ((per[k] || 0) >= 2 || (team[x.roster_id] || 0) >= 3 || (shape[sh] || 0) >= 1 || (gave[g] || 0) >= 2) continue;
    per[k] = (per[k] || 0) + 1; team[x.roster_id] = (team[x.roster_id] || 0) + 1; shape[sh] = 1; gave[g] = (gave[g] || 0) + 1;
    x.theirFit = valuer.fit(x.tp, swapIn(x.tp, x.get, x.give)).map(f => ({ ...f, inName: book.name(f.in), outName: f.out ? book.name(f.out) : "a waiver pickup" }));
    x.myFit = valuer.fit(mine.players, swapIn(mine.players, x.give, x.get)).map(f => ({ ...f, inName: book.name(f.in), outName: f.out ? book.name(f.out) : "a waiver pickup" }));
    delete x.tp; out.push(x);
    if (out.length >= limit) break;
  }
  return out;
}

// Waiver suggestions worth showing: a real edge (2+ pts this week or 1+ every week after), top 8, with the
// expert consensus attached
// A move is suggested only if its gain is bigger than what we don't know: this week's gain (2+ points, not costing
// value later), or a per-week gain above the uncertainty of the two projections (Oct 29: Collier for Derrick Jones
// Jr. at +1/week was suggested; each early-season average is uncertain by ~3 FP/G).
export function selectAdds(moves, consensus = {}, limit = 8) {
  return moves.filter(m => (m.weekGain >= 2 && m.rosGain >= 0) || m.rosGain >= (m.noise ?? 1))
    .slice(0, limit).map(m => ({ ...m, experts: consensus[m.pid] || null }));
}
// standard error of a player's projected FP/G: his game-to-game spread over the games behind his average
// (this season's games + PRIOR_GAMES pseudo-games of last season)
const spreadOf = Q => { const m = Q.reduce((a, b) => a + b, 0) / Q.length; return Math.sqrt(Q.reduce((a, b) => a + (b - m) ** 2, 0) / Q.length); };
export const projSE = (wp, p) => spreadOf(wp.qOf(p)) * wp.b.baseline(p) / Math.sqrt((wp.b.games[p] || []).length + PRIOR_GAMES);

// For each free agent, the drop that gains the most: this week's expected locked total (the real plan: open
// slots, today's games, locks already made) plus rest-of-season value. Protected = players the plan uses.
// Rest of season is valued above the roster's lock line (Nov 29, Valuer.weekly / lockLine): a pickup is worth the games
// of his that would beat what the slot gets anyway, so boom games count and steady sub-line games don't.
export function waiverMoves(wp, valuer, mine, candidates, protect, limit = 8) {
  const reserve = new Set(mine.reserve || []), L = valuer.lockLine((mine.players || []).filter(p => !reserve.has(p)));
  const baseWeek = wp.weekTotal(mine.players), baseRos = valuer.team(mine.players, false, L), out = [];
  for (const fa of candidates) {
    let best = null;
    for (const d of mine.players) {
      if (protect.has(d)) continue;
      const roster = swapIn(mine.players, [d], [fa.pid]);
      const week = wp.weekTotal(roster) - baseWeek, perWeek = valuer.team(roster, false, L) - baseRos;
      const gain = week + perWeek * valuer.discSum;
      if (!best || gain > best.gain) best = { drop: d, gain, week, perWeek };
    }
    if (best && best.gain > 0.3) out.push({ ...fa, drop: best.drop, dropName: wp.b.name(best.drop), line: L,
      noise: Math.round(Math.hypot(valuer.lineSE(fa.pid, L, projSE(wp, fa.pid)), valuer.lineSE(best.drop, L, projSE(wp, best.drop))) * 10) / 10,
      gain: Math.round(best.gain * 10) / 10, weekGain: Math.round(best.week * 10) / 10, rosGain: Math.round(best.perWeek * 10) / 10,
      bid: Math.min(40, Math.max(1, Math.round(best.perWeek * 3 + Math.max(0, best.week) * 0.5 + Math.min(fa.trend || 0, 20000) / 5000))) });
  }
  return out.sort((a, b) => b.gain - a.gain).slice(0, limit);
}
