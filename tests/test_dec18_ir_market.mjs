// Dec 18 (Ryan: "Why is it telling me to drop Jalen Duren, this is insane ... I don't think that's how you should
// devalue him"). Live case: Duren back from a 22-game injury, still on IR; the IR card said "release him" because his
// rest-of-season value (30.9/week) was the lowest on the roster. That number came from a play-chance bug (his injury
// absence read as a benching: every future game at 0.39x; fixed in test_dec18_injury_return.py). His market value
// (talent and history, playerValue) was 43.5, above five players who could have gone instead.
// Rule (engine irMoves): "release him" for lack of a real edge needs him to be the least valuable of everyone who could
// go by BOTH rest-of-season value and market value. Otherwise the best activation stands. Releasing for nothing can't
// be undone, so one wrong input mustn't be enough to call for it. Each option shows its market value.
import assert from "node:assert/strict";
import fs from "node:fs";
import { Book, WeekPlan, Valuer, irMoves } from "../site/engine.js";

const QS = JSON.parse(fs.readFileSync(new URL("../app/data/game_ratio_quantiles.json", import.meta.url)));
const WEEKS = { 3: ["2026-11-03", "2026-11-05", "2026-11-07"], 4: ["2026-11-10", "2026-11-12", "2026-11-14"], 5: ["2026-11-17", "2026-11-19"] };
const run = (priors, part = {}) => {
  const sched = [];
  for (const [w, ds] of Object.entries(WEEKS)) for (const d of ds) for (const t of ["AAA", "BBB", "CCC", "DDD", "RRR"])
    sched.push({ week: +w, date: d, home: { team: t }, away: { team: "X" }, status: "pre_game" });
  const ids = Object.keys(priors), rp = ["SF", "SF", "BN", "BN", "IR"];
  const players = Object.fromEntries(ids.map((p, i) => [p, [p, p === "R" ? "RRR" : "ABCD"[i % 4].repeat(3), ["SF"], null]]));
  const book = new Book({ scoring: {}, players, priors, gamelog: {}, weights: { rotowire: 1, model: 0, ctx: 0 }, part });
  const mine = { players: ids, reserve: ["R"] };
  const wp = new WeekPlan({ Q: QS, book, schedule: sched, week: 3, today: "2026-11-02", now: new Date("2026-11-02T18:00:00Z"),
    rosterPositions: rp, roster: mine, matchup: { starters: ["A", "B"], players_points: {} }, rosters: [mine], tips: {}, elig: () => true, locks: {} });
  const valuer = new Valuer({ book, schedule: sched, Q: QS, rosterPositions: rp, week: 3, today: "2026-11-02" });
  return irMoves(wp, valuer, mine, rp).activate[0];
};

// R is the best talent on the roster but his play chance is (wrongly) cut to 0.39x, so his rest-of-season value is the
// lowest: the old rule released him whenever no activation passed the noise test
const a = run({ A: 45, B: 30, C: 29, D: 28, R: 44 }, { R: 0.394 });
const self = a.options.find(o => o.release), others = a.options.filter(o => !o.release && !o.protected);
console.log("R talent 44, play chance x0.39:", a.call, a.best.dropName, "| own", self.value, "mkt", self.market,
  "|", others.map(o => `${o.dropName} ${o.value}/${o.market} gain ${o.gain}`).join(", "));
assert.ok(others.every(o => o.value >= self.value), "fixture: he is the least by rest-of-season value");
assert.ok(others.some(o => o.market < self.market), "fixture: someone who could go is worth less by market value");
assert.notEqual(a.call, "release", "a starter by market value isn't released on one depressed number");
assert.equal(typeof a.best.market, "number", "options carry their market value");

// least by both measures: still released (Nov 29 rule unchanged)
const b = run({ A: 45, B: 30, C: 25, D: 24, R: 12 });
assert.equal(b.call, "release");
console.log("ok: dec18 ir market");
