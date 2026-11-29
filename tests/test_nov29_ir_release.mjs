// Nov 29 (Ryan): "when a player is off IR and the app suggests a player to drop for them, it should also consider
// dropping that player himself if no one else is less valuable than him." Live case: Grayson Allen healthy on IR;
// the IR card listed every active player as a drop (Hezonja first) but never Allen himself, so the page couldn't show
// that releasing him was weighed at all.
// Rules (engine irMoves):
//  1. The returning player is one of the options ("release him": gain 0, his own per-week value), in the same list.
//  2. If he is the least valuable of the players who could go (unprotected), bringing him back must be a real edge,
//     the same test a waiver add has to pass (selectAdds: 2+ points this week without costing value later, or a per-week
//     gain above the projections' uncertainty). Activating him and dropping X IS adding him for X. Otherwise: release.
//  3. His games this week count when he is activated (before, weekTotal still treated him as on IR, so "this week" for
//     every activation was only what the dropped player took away).
//  4. With an open roster spot, activating him needs no drop.
import assert from "node:assert/strict";
import fs from "node:fs";
import { Book, WeekPlan, Valuer, irMoves } from "../site/engine.js";

const QS = JSON.parse(fs.readFileSync(new URL("../app/data/game_ratio_quantiles.json", import.meta.url)));
const WEEKS = { 3: ["2026-11-03", "2026-11-05", "2026-11-07"], 4: ["2026-11-10", "2026-11-12", "2026-11-14"], 5: ["2026-11-17", "2026-11-19"] };
// rDays: this week (week 3), teams other than R's and A's play only on these days (default: everyone plays every day)
const run = (priors, { rp = ["SF", "SF", "BN", "BN", "IR"], rDays = null, protect = new Set() } = {}) => {
  const sched = [];
  for (const [w, ds] of Object.entries(WEEKS)) for (const d of ds) for (const t of ["AAA", "BBB", "CCC", "DDD", "RRR"]) {
    if (+w === 3 && rDays && t !== "RRR" && t !== "AAA" && !rDays.includes(d)) continue;
    sched.push({ week: +w, date: d, home: { team: t }, away: { team: "X" }, status: "pre_game" });
  }
  const ids = Object.keys(priors);
  const players = Object.fromEntries(ids.map((p, i) => [p, [p, p === "R" ? "RRR" : "ABCD"[i % 4].repeat(3), ["SF"], null]]));
  const book = new Book({ scoring: {}, players, priors, gamelog: {}, weights: { rotowire: 1, model: 0, ctx: 0 } });
  const mine = { players: ids, reserve: ["R"] };
  const wp = new WeekPlan({ Q: QS, book, schedule: sched, week: 3, today: "2026-11-02", now: new Date("2026-11-02T18:00:00Z"),
    rosterPositions: rp, roster: mine, matchup: { starters: ["A", "B"], players_points: {} }, rosters: [mine], tips: {}, elig: () => true, locks: {} });
  const valuer = new Valuer({ book, schedule: sched, Q: QS, rosterPositions: rp, week: 3, today: "2026-11-02" });
  return irMoves(wp, valuer, mine, rp, protect).activate[0];
};

// 1. he is his own option, with gain 0 and his own value
let a = run({ A: 45, B: 30, C: 25, D: 24, R: 38 });
const self = a.options.find(o => o.drop === "R");
assert.ok(self, "the returning player is one of the drop options");
assert.equal(self.release, true); assert.equal(self.gain, 0);
assert.equal(a.call, "activate"); assert.equal(a.best.drop, "D");
console.log("R 38 vs bench 25/24:", a.call, "drop", a.best.dropName, a.best.gain, "| options:", a.options.map(o => `${o.dropName} ${o.gain}`).join(", "));

// 2. worse than everyone: release him, and the best option IS him
a = run({ A: 45, B: 30, C: 25, D: 24, R: 12 });
assert.equal(a.call, "release"); assert.equal(a.best.drop, "R");

// 3. his games this week count once he's back: R has 3 games this week and B's slot partner has the same 3, so
//    activating R for the bench player D (who also plays 3) changes this week by about R's value over D's, not 0 - D
a = run({ A: 45, B: 23, C: 24, D: 22, R: 30 });
assert.ok(a.best.weekGain >= 0, `activating a better player doesn't lose points this week (${a.best.weekGain})`);

// 4. least valuable, with only a this-week schedule edge and a per-week loss: the waiver test fails, release him.
//    This week R plays 3 games while B (the second starter) and the bench play once, so with his games counted R would
//    take B's slot this week: a this-week gain, but he is worth less than every other player after this week.
a = run({ A: 45, B: 26, C: 25, D: 24.5, R: 22 }, { rDays: ["2026-11-03"] });
const best = a.options.filter(o => !o.release)[0];
console.log("R 22 (least valuable):", a.call, "| best activation:", best.dropName, best.gain, best.weekGain, best.rosGain, "noise", best.noise);
assert.equal(a.call, "release", "least valuable and no real edge: drop him himself");
assert.equal(a.best.drop, "R");

// 5. least valuable but a clear per-week gain (here: an open roster spot, nobody has to go) still activates
a = run({ A: 45, B: 30, C: 25, R: 22 }, { rp: ["SF", "SF", "BN", "BN", "IR"] });
assert.equal(a.call, "activate", "an open roster spot: bring him back");
assert.equal(a.best.drop, null, "no drop needed");

// 6. protected players never get suggested, and if every active player is protected the only option is releasing him
a = run({ A: 45, B: 30, C: 25, D: 24, R: 38 }, { protect: new Set(["A", "B", "C", "D"]) });
assert.equal(a.call, "release"); assert.equal(a.best.drop, "R");
console.log("ok: nov29 ir release");
