// Nov 29 (Ryan): "I would value waiver adds with higher boom value per game than ones that are consistent for many
// games at like amounts that I don't want to lock." In Lock-In each slot keeps one game, and on a deep roster a slot
// almost always has a game near the roster's lock line from someone. So a steady 30 who plays 4 games a week rarely
// gives a slot the game it keeps; a 27 who now and then scores 50+ does.
// Before: the waiver ranking's rest-of-season part used plain lock-in value (each week's best-of-his-games), which
// gives a steady 4-game player credit for every game, and ranked him over the boom player.
// Rule: rest of season is valued above the lock line L = the per-game average of the roster's Nth-best player
// (N = starting slots): only E[max(slot keeps, L)] - L counts (Valuer.weekly with L, waiverMoves).
// Evidence: tools/waiver_study.mjs on Ryan's roster (300 simulated weeks x 3 seeds, the engine playing each week).
import assert from "node:assert/strict";
import fs from "node:fs";
import { Book, WeekPlan, Valuer, waiverMoves } from "../site/engine.js";

const QS = JSON.parse(fs.readFileSync(new URL("../app/data/game_ratio_quantiles.json", import.meta.url)));
// weeks 3-8; team S (steady FA) plays 4 games every week, everyone else 3
const sched = [];
for (let w = 3; w <= 8; w++) {
  const d0 = new Date(Date.UTC(2026, 10, 2 + 7 * (w - 3)));
  const day = k => { const x = new Date(d0); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
  for (const t of ["T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "BOOM", "S"])
    for (const k of t === "S" ? [0, 2, 4, 6] : [1, 3, 5]) sched.push({ week: w, date: day(k), home: { team: t }, away: { team: "X" }, status: "pre_game" });
}
// Ryan-like roster: 6 starters (stars to mid), 3 bench; FAs: steady 33 (spread 0.6, 4 games) and boom 28 (spread 1.5, 3).
// Before Nov 29: S33 gain 3.6 (+0.8/week) ranked over BOOM28 2.9 (+0.6/week).
const mineP = { A: 60, B: 50, C: 45, D: 42, E: 40, F: 38, G: 36, H: 34, I: 24 };
const fas = { S33: 33, BOOM28: 28 };
const priors = { ...mineP, ...fas };
const team = p => (p === "S33" ? "S" : p === "BOOM28" ? "BOOM" : "T" + (Object.keys(mineP).indexOf(p) % 8));
const players = Object.fromEntries(Object.keys(priors).map(p => [p, [p, team(p), ["SF"], null]]));
const book = new Book({ scoring: {}, players, priors, gamelog: {}, weights: { rotowire: 1, model: 0, ctx: 0 }, vol: { S33: 0.6, BOOM28: 1.5 } });
const rp = ["SF", "SF", "SF", "SF", "SF", "SF", "BN", "BN", "BN"];
const mine = { players: Object.keys(mineP), reserve: [] };
const wp = new WeekPlan({ Q: QS, book, schedule: sched, week: 3, today: "2026-11-02", now: new Date("2026-11-02T18:00:00Z"),
  rosterPositions: rp, roster: mine, matchup: { starters: ["A", "B", "C", "D", "E", "F"], players_points: {} }, rosters: [mine], tips: {}, elig: () => true, locks: {} });
const valuer = new Valuer({ book, schedule: sched, Q: QS, rosterPositions: rp, week: 3, today: "2026-11-02", freeAgents: Object.keys(fas) });

assert.equal(valuer.lockLine(mine.players), 38, "lock line = the 6th-best average on a 6-slot roster");
const moves = waiverMoves(wp, valuer, mine, Object.keys(fas).map(pid => ({ pid, name: pid })), new Set(), 8);
const by = Object.fromEntries(moves.map(m => [m.pid, m]));
console.log(moves.map(m => `${m.pid}: gain ${m.gain} (week ${m.weekGain}, per week ${m.rosGain}) drop ${m.dropName}, line ${m.line}`).join("\n"));
assert.ok(by.BOOM28, "the boom pickup is suggested");
assert.ok(!by.S33 || by.BOOM28.rosGain > by.S33.rosGain, "boom 28 is worth more per week after than steady 33 with more games");
assert.equal(moves[0].pid, "BOOM28", "and ranks first");
assert.equal(by.BOOM28.line, 38);
assert.ok(valuer.perWeek("BOOM28", 38) > valuer.perWeek("S33", 38), "more of his week is above the line");
// with no line (plain lock-in value), the steady player with more games looks at least as good: the old ranking
assert.ok(valuer.perWeek("S33") > valuer.perWeek("BOOM28"), "plain lock-in value still favors the steady 4-game player");
console.log("ok: nov29 boom adds");
