import { Book, WeekPlan, Valuer, WINS_PER_SCORE, eligFromSnaps, mergeSnaps, sleeperLocksFor, lockedTotal, mergeMatchups, irMoves, studyBarScale, usesFaab, waiverMoves, weekDays, teamGames, fits, range80 } from "./engine.js";

// ---- config -----------------------------------------------------------------------------------
const LEAGUE = "1400915575915491328", USER = "1388708038000533504";
const STATE = "https://raw.githubusercontent.com/rwalwan/fantasybasketball/state/";
const S1 = "https://api.sleeper.app/v1", S2 = "https://api.sleeper.com";
const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=";
const ESPN_TEAM = { NY: "NYK", GS: "GSW", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS" };
// Backend (Cloudflare Worker). One-time setup per device: open the site with #api=<url>&key=<write key>.
let START_TAB = null;     // #tab=matchup opens that tab (also used by the job's screenshot of it)
(() => { const h = new URLSearchParams(location.hash.slice(1)); START_TAB = h.get("tab");
  if (h.get("api")) { try { localStorage.setItem("lockdesk_api", h.get("api")); localStorage.setItem("lockdesk_key", h.get("key") || ""); } catch {}
    history.replaceState(null, "", location.pathname); } })();
const API = (() => { try { return localStorage.getItem("lockdesk_api") || ""; } catch { return ""; } })();
const KEY = (() => { try { return localStorage.getItem("lockdesk_key") || ""; } catch { return ""; } })();

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const r1 = v => (Math.round(v * 10) / 10).toFixed(1);
const day = d => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", day: "numeric" });
const tipTime = t => t ? new Date(t).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
const until = t => { const m = Math.round((new Date(t) - Date.now()) / 60000); return m <= 0 ? "now" : m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`; };
const etToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
// offline: the home-screen app's service worker serves the last saved copy, marked x-lockdesk-cached -> banner
let offlineSince = null;
const get = async (url, opt = {}) => {
  // Sleeper's CDN can serve copies from hours earlier: a unique query string gets the current one
  const u = /sleeper\.(app|com)/.test(url) && !opt.method ? `${url}${url.includes("?") ? "&" : "?"}_=${Date.now()}` : url;
  const r = await fetch(u, { cache: "no-store", ...opt });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  if (r.headers.get("x-lockdesk-cached")) offlineSince = Math.min(offlineSince ?? Infinity, +r.headers.get("x-lockdesk-saved") || 0);
  return r.json();
};
const offlineBanner = since => `<div class="banner" style="background:var(--riskbg);color:var(--risk)">⚠ Offline: showing saved data${since ? ` from ${esc(new Date(since).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))}` : ""}. Scores, locks and injuries may have changed.</div>`;
const soft = url => get(url).catch(() => ({}));
// ESPN rejects CORS preflights, and cache:"no-store" makes Chrome add headers that trigger one.
// So scoreboard requests use a plain GET with a cache-busting query param instead.
const espnGet = d => fetch(`${ESPN}${d.replace(/-/g, "")}&_=${Math.floor(Date.now() / 60000)}`).then(r => r.ok ? r.json() : {}).catch(() => ({}));

// ---- local answers (until a backend is connected these live in this browser) --------------------
const local = { get: k => { try { return JSON.parse(localStorage.getItem(k) || "{}"); } catch { return {}; } },
                set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
async function saveAnswer(kind, key, value) {
  const store = local.get(kind); store[key] = value; local.set(kind, store);
  if (API) {
    const [k, w] = kind.startsWith("locks_w") ? ["locks", kind.slice(7)] : [kind, base.week];
    fetch(`${API}/answer`, { method: "POST", headers: { "content-type": "application/json", "x-key": KEY },
      body: JSON.stringify({ kind: k, week: w, key, value }) }).catch(() => {});
  }
}

// ---- data ---------------------------------------------------------------------------------------
let base = null, live = null, tab = "locks";
async function loadBase() {
  const [experts, Q, league, players, priors, gamelog, schedule, lg, vol, priorMin, part, learnedNums] = await Promise.all([
    get("static/experts.json").catch(() => ({ weights: null, sources: [] })), get("static/quantiles.json"), get(`${S1}/league/${LEAGUE}`), get("static/players.json"), get("static/priors.json"),
    get("static/gamelog.json"), get(`${S2}/schedule/nba/regular/${new Date().getFullYear() - (new Date().getMonth() < 7 ? 1 : 0)}`),
    get(`${S1}/league/${LEAGUE}/users`), get("static/volatility.json").catch(() => ({})),
    get("static/priors_min.json").catch(() => ({})), get("static/participation.json").catch(() => ({})),
    get("static/learned.json").catch(() => ({}))]);
  const today = etToday();
  const weeks = schedule.filter(g => g.week).map(g => [g.date, g.week]).sort();
  const week = (weeks.filter(([d]) => d <= today).at(-1) || weeks[0])[1];
  base = { experts, Q: Q.quantiles, QS: Q, league, players, priors, gamelog, schedule, users: Object.fromEntries(lg.map(u => [u.user_id, u.display_name])), week, vol, priorMin, part, learnedNums };
}
async function loadLive() {
  const { week, league } = base, season = league.season;
  const days = weekDays(base.schedule, week), today = etToday();
  const tipDays = days.filter(d => d >= today || d === days.find(x => x >= today));
  const [schedule, rosters, matchups, stats, proj, trending, snapsGh, overridesGh, locksGh, oppSnaps, backend, tips, news, claims, moves, context, insights, learning, avail, usage, others, health, winprob, absence] = await Promise.all([
    get(`${S2}/schedule/nba/regular/${season}`).catch(() => base.schedule),
    get(`${S1}/league/${LEAGUE}/rosters`), get(`${S1}/league/${LEAGUE}/matchups/${week}`).then(async m => mergeMatchups(m, [await get(`https://api.sleeper.com/v1/league/${LEAGUE}/matchups/${week}`).catch(() => null)])),
    get(`${S2}/stats/nba/${season}/${week}?season_type=regular`), get(`${S2}/projections/nba/${season}/${week}?season_type=regular`),
    get(`${S1}/players/nba/trending/add?lookback_hours=24&limit=50`).catch(() => []),
    soft(`${STATE}lineups_${season}_w${week}.json`), soft(`${STATE}eligibility_overrides.json`), soft(`${STATE}locks_w${week}.json`),
    soft(`${STATE}opp_lineups_${season}_w${week}.json`),
    API ? soft(`${API}/state?season=${season}&week=${week}`) : Promise.resolve({}),
    get(`static/tips.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({})),
    get(`static/news.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({ items: [], mine: [] })),
    get(`static/claims.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({ experts: [], consensus: {}, recent: [] })),
    get(`static/moves.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({ adds: [], trades: [] })),
    get(`static/context.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({})),
    get(`static/insights.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({ notes: [], trends: [], openings: [] })),
    get(`static/learning.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({})),
    get(`static/availability.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => null),
    get(`static/usage.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({})),
    get(`static/league_study.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => null),
    get(`static/health.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({})),
    get(`static/winprob.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => null),
    get(`static/absence.json?_=${Math.floor(Date.now() / 60000)}`).catch(() => ({}))]);
  // backend (minute-level lineup records, shared answers) wins over the 15-minute GitHub state branch
  const snaps = mergeSnaps(snapsGh, backend.lineups);
  // the opponent's too (Nov 26: the Worker samples both lineups four times a minute; the state branch has the job's 15-minute copy)
  const oppSnapsAll = mergeSnaps(oppSnaps, backend.oppLineups);
  const overrides = { ...overridesGh, ...(backend.elig || {}) };
  const locks = { ...locksGh, ...(backend.locks || {}) };
  base.schedule = schedule;
  live = { rosters, matchups, stats, proj, trending, snaps, oppSnaps: oppSnapsAll, overrides, locks, tips, news, claims, moves, context, insights, learning, avail, usage, others, health, winprob, absence, backend: !!backend.ok, injuries: backend.injuries?.items || null, sleeperLocks: backend.sleeperLocks || null, at: new Date() };
  void tipDays;
}

// ---- eligibility: was the player in a starting slot when that game tipped? ----------------------
function eligFn(starters) {
  // same rules as the job (engine.js eligFromSnaps): record's slot must be a starting slot, and the slot he's in now
  return eligFromSnaps(live.snaps, { ...live.overrides, ...local.get("elig") }, isTipped);
}
let bookRef = null;
const isTipped = (pid, date) => { const t = live.tips[`${date}|${bookRef?.team(pid)}`]; return t ? new Date(t) <= new Date() : date < etToday(); };

// ---- compute + render ---------------------------------------------------------------------------
// Lock style (your preference, kept on this device) and a what-if (this session only): see engine.js build opts
const prefGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const prefSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
let lockBias = prefGet("lockBias", 0), whatIf = {};
const STYLE = v => v <= -0.15 ? "Safest: lock early" : v < 0 ? "Safer: lock more" : v === 0 ? "Balanced (the engine's call)" : v < 0.15 ? "Gamble: wait for more" : "Big gamble: wait for a big game";
function compute() {
  const book = new Book({ scoring: base.league.scoring_settings, players: base.players, priors: base.priors,
                          gamelog: base.gamelog.games, weights: base.experts.weights, ctx: live.context || {}, avail: live.avail, usage: live.usage, vol: base.vol, priorMin: base.priorMin, part: base.part,
                          baseline: base.learnedNums?.baseline, winTemp: base.learnedNums?.win_temp, upside: base.learnedNums?.upside, absence: live.absence });
  bookRef = book;
  book.addStats(live.stats); book.addProjections(live.proj);
  book.applyReports(live.injuries);            // team injury reports read every minute before tips (Nov 28)
  const mine = live.rosters.find(r => r.owner_id === USER);
  const my = live.matchups.find(m => m.roster_id === mine.roster_id);
  const opp = live.matchups.find(m => m.matchup_id === my.matchup_id && m.roster_id !== mine.roster_id);
  const locks = { ...live.locks, ...local.get(`locks_w${base.week}`) };
  const wp = new WeekPlan({ Q: base.QS, book, schedule: base.schedule, week: base.week, today: etToday(), now: new Date(),
    rosterPositions: base.league.roster_positions, roster: mine, matchup: my, rosters: live.rosters, tips: live.tips,
    elig: eligFn(my.starters), locks, sleeperLocks: sleeperLocksFor(live.sleeperLocks, mine.roster_id) });
  // opponent's outlook from the same engine (their recent games assumed countable), then my matchup-aware plan
  let oppOut = null, oppPlan = null;
  const oppRoster = opp && live.rosters.find(r => r.roster_id === opp.roster_id);
  if (oppRoster) {
    oppPlan = new WeekPlan({ Q: base.QS, book, schedule: base.schedule, week: base.week, today: etToday(), now: new Date(),
      rosterPositions: base.league.roster_positions, roster: oppRoster, matchup: opp, rosters: live.rosters, tips: live.tips,
      elig: eligFromSnaps(live.oppSnaps), locks: {}, sleeperLocks: sleeperLocksFor(live.sleeperLocks, oppRoster.roster_id) }).build({ humanLocks: live.others?.opponent_model_ready ? live.others.lock_rate_eligible : null, barScale: studyBarScale(live.others) });
    oppOut = { mean: oppPlan.outlook.mean, var: oppPlan.outlook.var };
  }
  const waivers = wp.waivers(live.trending);
  const valuer = new Valuer({ book, schedule: base.schedule, Q: base.QS, rosterPositions: base.league.roster_positions, week: base.week, today: etToday(), settings: base.league.settings,
                              freeAgents: waivers.list.map(x => x.pid) });
  const barScale = studyBarScale(live.others);
  const basePlan = wp.build({ opp: oppOut, lockBias, barScale, rotate: true });
  const plan = Object.keys(whatIf).length ? wp.build({ opp: oppOut, lockBias, barScale, force: whatIf, rotate: true }) : basePlan;
  // every free agent scored the same way Moves does: best drop, this week's locked-points change + rest of season
  const protect = new Set([...(mine.reserve || []),
    ...plan.slots.filter(s => ["locked", "lock", "keep", "live", "confirm"].includes(s.action)).map(s => s.pid),
    ...plan.slots.flatMap(s => [s.today?.pid, s.today?.relief?.pid, s.later?.pid]).filter(Boolean)]);
  const best = Object.fromEntries(waiverMoves(wp, valuer, mine, waivers.list, protect, 999).map(m => [m.pid, m]));
  for (const x of waivers.list) Object.assign(x, best[x.pid] ? { drop: best[x.pid].dropName, gain: best[x.pid].gain, weekGain: best[x.pid].weekGain,
    rosGain: best[x.pid].rosGain, bid: best[x.pid].bid } : { drop: null, gain: 0, bid: 0 });
  waivers.list.sort((a, b) => b.gain - a.gain);
  // IR: healthy players still on IR (who to drop to bring them back, or release them), Out players with an open IR spot
  const banked = new Set(plan.slots.filter(s => ["locked", "keep", "live"].includes(s.action)).map(s => s.pid));
  const ir = irMoves(wp, valuer, mine, base.league.roster_positions, banked);
  return { book, wp, valuer, plan, basePlan, oppPlan, waivers, mine, my, opp, ir };
}

const LABEL = { lock: "Lock", keep: "Counts", pass: "Pass", start: "Start", locked: "Locked", confirm: "Confirm", live: "Live", "fallback-risk": "Fallback" };
function render() {
  const c = compute(), { plan, my, opp, mine } = c;
  const oppOwner = live.rosters.find(r => r.roster_id === opp?.roster_id)?.owner_id;
  // Sleeper's servers can return different copies of the same matchup (Nov 1): say so instead of picking one silently
  const copies = m => [m?.points, ...(m?.alt || []).map(a => a.points)].filter(v => v != null).map(v => r1(v / 10));
  const split = my.disagree || opp?.disagree ? `<span class="pos" style="display:block;color:var(--risk)">⚠ Sleeper's servers disagree right now: you ${[...new Set(copies(my))].join(" / ")}, them ${[...new Set(copies(opp))].join(" / ")}. Locks you marked are held at the game you locked.</span>` : "";
  $("score").innerHTML = `<b>${lockedTotal(plan).toFixed(1)}</b> – ${lockedTotal(c.oppPlan).toFixed(1)}<span>locked so far vs ${esc(base.users[oppOwner] || "opponent")} ${usesFaab(base.league.settings, live.rosters) ? ` · FAAB $${base.league.settings.waiver_budget - (mine.settings?.waiver_budget_used || 0)}` : ""}</span>${split}`;
  $("metatext").textContent = `${base.league.name} · week ${base.week} · live ${live.at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;

  // ONE source: plan.actions (top summary), plan.slots (cards + table). Phone alerts read the same lists.
  const acts = plan.actions.filter(a => !a.by || new Date(a.by) > new Date());
  const topAdd = live.moves?.adds?.[0];
  const nextBy = acts.filter(a => a.kind !== "pass" && a.by).map(a => a.by).sort()[0];
  // relief: the window opens when the first game should be over (tip + 2.5 h) and closes at the new player's tip
  const when = a => a.kind === "relief" ? (Date.parse(a.by) - Date.parse(a.from) < 20 * 60000 ? `right after his game ends, before ${tipTime(a.by)} (tight)` : `between ${tipTime(a.from)} and ${tipTime(a.by)}`)
    : a.kind === "move" ? `best ~${tipTime(a.best)}, by ${tipTime(a.by)}` : a.by ? `by ${tipTime(a.by)}` : "";
  const passes = acts.filter(a => a.kind === "pass");
  const ol = plan.outlook;
  // projected FINAL totals; range = 80% band (±1.28 sd); win chance = P(your final > theirs), normal approximation
  const band = (m, sd) => `${Math.round(m - 1.28 * sd)}–${Math.round(m + 1.28 * sd)}`, pct = p => p < 0.01 ? "<1%" : p > 0.99 ? ">99%" : Math.round(p * 100) + "%";
  const mline = ol?.opp ? `<div class="pos" style="margin-bottom:6px" title="Projected final: locked games + live games' remaining projection + the expected value of every open slot. Range = 80% likely band. Win chance = probability your final beats theirs.">Projected final: you <b>${r1(ol.mean)}</b> <span class="pos">(${band(ol.mean, ol.sd)})</span> vs ${esc(base.users[oppOwner] || "opponent")} <b>${r1(ol.opp.mean)}</b> <span class="pos">(${band(ol.opp.mean, Math.sqrt(ol.opp.var))})</span> · win chance <b>${pct(ol.winProb)}</b></div>` : "";
  $("now").innerHTML = mline + (nextBy ? `<b>Next deadline:</b> <span class="when">${until(nextBy)}</span> (${esc(tipTime(nextBy))})` : "<b>No deadlines pending.</b>") +
    `<ul>${acts.filter(a => a.kind !== "pass").map(a => { const [w, ...rest] = a.text.split(" "); return `<li><b>${esc(w)}</b> ${esc(rest.join(" "))} <span class="pos">· ${esc(when(a))}</span></li>`; }).join("")}` +
    c.ir.activate.map(x => `<li><b>IR</b> ${esc(x.name)} is ${esc(x.status)}: ${x.call === "activate" ? (x.best.drop ? `activate him, drop ${esc(x.best.dropName)}` : "activate him (open roster spot)") : "release him"} <span class="pos">· Sleeper blocks adds until he's off IR · Moves tab</span></li>`).join("") +
    c.ir.toIR.map(x => `<li><b>IR</b> move ${esc(x.name)} (${esc(x.status)}) to IR <span class="pos">· frees a roster spot</span></li>`).join("") +
    (passes.length ? `<li><b>Pass</b> ${passes.map(a => esc(a.text.replace(/^Don't lock /, ""))).join(", ")} <span class="pos">· waiting is worth more</span></li>` : "") +
    (topAdd ? `<li><b>Waiver</b> add ${esc(topAdd.name)}, drop ${esc(topAdd.dropName)}${usesFaab(base.league.settings, live.rosters) ? ` — bid $${topAdd.bid}` : ""} <span class="pos">· Moves tab</span></li>` : "") + `</ul>`;

  // lock style + what-if summary (what changes vs the plan)
  let wi = "";
  if (Object.keys(whatIf).length) {
    const bp = c.basePlan, ch = [];
    plan.slots.forEach((s, i) => {
      const b = bp.slots[i], tn = x => x?.today ? `${x.today.name}${x.today.relief ? ` → ${x.today.relief.name}` : ""}` : x?.later ? `${x.later.name} (${day(x.later.date)})` : "—";
      if (s.action !== b.action || tn(s) !== tn(b)) ch.push(`${esc(s.slot)}: ${esc(b.action === s.action ? "" : `${LABEL[b.action] || b.action} → ${LABEL[s.action] || s.action}, `)}${esc(tn(b))} → <b>${esc(tn(s))}</b>`);
    });
    const d = plan.outlook.mean - bp.outlook.mean;
    wi = `<div class="box" style="border-color:var(--risk)"><div class="row"><span><b>What-if</b>: ${Object.entries(whatIf).map(([p, v]) => `${v === "lock" ? "lock" : "don't lock"} ${esc(bookRef.name(p))}`).join(", ")}</span><button data-whatif="*" data-v="">Back to the plan</button></div>` +
      `<div class="row"><span class="pos">Projected final ${r1(bp.outlook.mean)} → <b>${r1(plan.outlook.mean)}</b> (${d >= 0 ? "+" : ""}${r1(d)})${bp.outlook.winProb != null ? ` · win chance ${pct(bp.outlook.winProb)} → <b>${pct(plan.outlook.winProb)}</b>` : ""}</span></div>` +
      (ch.length ? `<div class="row"><span class="pos">Lineup changes: ${ch.join(" · ")}</span></div>` : `<div class="row"><span class="pos">No other lineup changes.</span></div>`) + `</div>`;
  }
  $("lockstyle").innerHTML = `<div class="box"><div class="row"><span><b>Lock style</b>: ${esc(STYLE(lockBias))}${lockBias ? ` <span class="pos">· bars × ${(1 + lockBias).toFixed(2)}</span>` : ""}</span></div>` +
    (plan.barScale !== 1 ? `<div class="row"><span class="pos">Bars include a ×${plan.barScale.toFixed(2)} calibration from ${(live.others?.starter_weeks || 0).toLocaleString()} real starter-weeks in other Lock-In leagues (that rule scored ${live.others?.best_scale?.vs_current}% of projection more).</span></div>` : "") +
    `<div class="row"><span class="pos">safer</span><input type="range" id="biasr" min="-0.2" max="0.2" step="0.05" value="${lockBias}" style="flex:1;margin:0 8px"><span class="pos">gamble</span></div></div>` + wi;
  const eligAnswers = { ...live.overrides, ...local.get("elig") };
  $("slots").innerHTML = plan.slots.map(s => {
    const mvd = s.movedFrom ? `<div class="nums" style="color:var(--pass)">↔ <b>Move him here from ${esc(s.movedFrom)} first</b> <span class="pos">· his game stays lockable, and ${esc(s.movedFrom)} stays open for more players</span></div>` : "";
    const nums = mvd + (s.score != null && s.action !== "locked" && s.action !== "live" ? `<div class="nums">game <b>${r1(s.score)}</b>${s.bar != null ? ` · bar ${r1(s.bar)}${s.yourBar != null && s.yourBar !== s.bar ? ` (yours ${r1(s.yourBar)})` : ""}` : ""}${s.deadline ? ` · decide by ${esc(tipTime(s.deadline.tip) || day(s.deadline.date))}` : ""}</div>` +
      (s.pWaitBeats != null && s.deadline ? `<div class="nums">lock certainty <b>${Math.round((1 - s.pWaitBeats) * 100)}%</b> <span class="pos">· waiting ends higher in ${Math.round(s.pWaitBeats * 100)}% of 3,000 simulated weeks</span></div>` : "") : "");
    const td = s.today ? `<div class="nums">today: <b>${esc(s.today.name)}</b> ${esc(tipTime(s.today.tip))}${s.today.keepBar > 0.05 ? ` · keep if ≥ ${r1(s.today.keepBar)}` : ""}${s.today.relief ? ` · else ${esc(s.today.relief.name)}` : ""}</div>` : "";
    let acts2 = "";
    if (s.action === "confirm") acts2 = `<button data-elig="${s.gameDate}|${s.pid}" data-v="1">He was starting</button><button data-elig="${s.gameDate}|${s.pid}" data-v="0">He was on my bench</button>`;
    if (["lock", "pass", "confirm", "keep"].includes(s.action)) acts2 += `<button data-lock="${s.pid}" data-date="${esc(s.gameDate || "")}">I locked this</button>`;
    // Nov 26: a bench trip between two lineup samples (Cam Spencer) left a game Sleeper won't lock looking lockable.
    // One tap tells Lock Desk so (an eligibility answer for that game); the undo button below takes it back.
    if (["lock", "pass"].includes(s.action) && s.gameDate) acts2 += `<button data-elig="${s.gameDate}|${s.pid}" data-v="0">Sleeper won't let me lock this</button>`;
    if (s.action === "locked") acts2 = `<button data-unlock="${s.pid}">Not locked</button>`;
    const marked = s.pid && s.action !== "locked" ? Object.entries(eligAnswers).filter(([k, v]) => v === false && k.endsWith(`|${s.pid}`) && weekDays(base.schedule, base.week).includes(k.split("|")[0])).map(([k]) => k.split("|")[0]) : [];
    for (const d of marked) acts2 += `<button data-elig="${d}|${s.pid}" data-v="1">Undo: Sleeper does let me lock his ${esc(day(d))} game</button>`;
    if (["lock", "pass"].includes(s.action) && s.deadline) acts2 += s.whatIf ? `<button data-whatif="${s.pid}" data-v="">Back to the plan</button>`
      : `<button data-whatif="${s.pid}" data-v="${s.action === "lock" ? "pass" : "lock"}">What if I ${s.action === "lock" ? "don't lock" : "lock"}?</button>`;
    return `<div class="slot ${s.action}"><div class="top"><span><span class="pos">${esc(s.slot)}</span> <span class="nm">${esc(s.name)}</span>${s.status ? `<span class="st">${esc(s.status)}</span>` : ""}</span><span class="tag">${LABEL[s.action] || s.action}</span></div><p>${esc(s.detail)}</p>${nums}${td}${acts2 ? `<div class="acts">${acts2}</div>` : ""}</div>`;
  }).join("");

  const STATE_TXT = { locked: "locked", live: "game in progress", lock: "lock this game", keep: "counts as is", confirm: "check, then lock" };
  $("lineup").innerHTML = `<div class="wrap" style="border:0"><table><tr><th>Slot</th><th>Now</th><th>Plan for today</th><th>Tip</th><th>Keep his game if ≥</th><th>If he misses it</th></tr>` +
    plan.slots.map(x => {
      const t = x.today;
      const planCell = STATE_TXT[x.action] && !t ? `<span class="pos">${STATE_TXT[x.action]}</span>`
        : t ? (t.move ? `<span class="mv">${esc(t.name)}</span>` : esc(t.name))
        : x.later ? `<span class="pos">no game today · ${esc(x.later.name)} ${esc(day(x.later.date))}</span>` : `<span class="pos">nobody eligible plays</span>`;
      return `<tr><td class="pos">${esc(x.slot)}</td><td>${esc(x.name)}</td><td>${planCell}</td><td class="pos">${t ? esc(tipTime(t.tip)) : ""}</td>` +
        `<td class="n">${t ? (t.keepBar > 0.05 ? r1(t.keepBar) : "any score") : ""}</td><td>${t?.relief ? `${esc(t.relief.name)} <span class="pos">(tips ${esc(tipTime(t.relief.tip))})</span>` : ""}</td></tr>`;
    }).join("") + `</table></div>` +
    (plan.idle.length ? `<div class="row"><span class="pos">Also playing today without a slot: ${plan.idle.map(x => esc(x.name)).join(", ")}</span></div>` : "");

  const today = etToday();
  $("grid").innerHTML = `<tr><th>Player</th><th>Pos</th>${plan.days.map(d => `<th class="${d === today ? "today" : ""}">${day(d)}</th>`).join("")}<th>Left</th></tr>` +
    plan.grid.map(r => `<tr><td>${r.starter ? "" : '<span class="pos">BN </span>'}${esc(r.name)}${r.status ? `<span class="st">${esc(r.status)}</span>` : ""}${r.locked ? ' <span class="pos">🔒</span>' : ""}</td><td class="pos">${esc(r.pos)}</td>` +
      r.cells.map((x, i) => { const td = plan.days[i] === today ? " today" : "";
        if (!x) return `<td class="c${td}"></td>`;
        if (x.kind === "played") return `<td class="c played${x.started === false ? " bench" : ""}${td}" title="vs ${esc(x.opp)} · ${x.started === false ? "from your bench: not lockable" : x.started ? "in your lineup" : "lineup at tip unknown"}">${r1(x.fp)}${x.started == null ? "?" : ""}</td>`;
        if (x.kind === "live") return `<td class="c livec${td}" title="in progress: not final yet">${x.fp != null ? r1(x.fp) + "…" : "live"}</td>`;
        return `<td class="c up${td}" title="vs ${esc(x.opp)}${x.tip ? " · " + esc(tipTime(x.tip)) : ""}">${Math.round(x.mu)}</td>`; }).join("") + `<td class="n">${r.left}</td></tr>`).join("");

  const w = c.waivers;
  $("waivers").innerHTML = `<tr><th>Player</th><th>Team</th><th>Pos</th><th>FP/G</th><th>Games left</th><th title="Expected locked points gained this week with the best drop">This week</th><th title="Lock-in points per week after this one, counting only games above your lock line (your 10th-best player's average): boom games count, steady games you wouldn't lock don't">Per week after</th><th>Drop</th><th>Last 3</th><th>Adds 24h</th><th>Experts</th><th>Bid</th></tr>` +
    w.list.map(x => `<tr><td>${esc(x.name)}${x.status ? `<span class="st">${esc(x.status)}</span>` : ""}</td><td>${esc(x.team)}</td><td class="pos">${esc(x.pos)}</td><td class="n">${r1(x.fpg)}</td><td class="n">${x.left}</td><td class="n">${x.drop ? (x.weekGain >= 0 ? "+" : "") + r1(x.weekGain) : "–"}</td><td class="n">${x.drop ? (x.rosGain >= 0 ? "+" : "") + r1(x.rosGain) : "–"}</td><td class="pos">${x.drop ? esc(x.drop) : "no gain"}</td><td class="n">${x.recent.map(r1).join(" / ") || "–"}</td><td class="n">${x.trend.toLocaleString()}</td><td class="n">${consCell(x.pid)}</td><td class="n">${x.bid && usesFaab(base.league.settings, live.rosters) ? "$" + x.bid : "–"}</td></tr>`).join("");

  try { renderMatchup(c, oppOwner); } catch (e) { console.error("matchup view:", e); $("h2h").innerHTML = `<div class="box"><div class="row"><span class="pos">Matchup view failed: ${esc(e.message)}</span></div></div>`; }
  renderTrades(c);
  renderExperts();
  renderNews();
  renderMoves();
  renderIR(c.ir);
  renderResearch(c);
  renderInsights(c);
  const sl = live.sleeperLocks;
  const slNote = sl?.status === "ok" ? ` Locks for both teams come straight from Sleeper (checked every minute${sl.source === "public" ? "; from Sleeper's public record, because your Sleeper login on the backend isn't working" : ""}).`
    : sl ? ` Sleeper lock feed unavailable (${sl.status}): locks come from your marks and lineup records, and the opponent's are estimated.` : "";
  $("foot").textContent = `Plan's expected total from open slots: ${r1(plan.expectedTotal || 0)}.${slNote} Recomputed every minute from Sleeper (scores, schedule, injuries). A game is lockable only if he was starting when it tipped; lineups are recorded by the scheduled job (every 15 min) and by this page while it's open. ${live.backend ? "Answers sync to your backend, and lineups are recorded every minute." : "Answers are saved in this browser only (backend not connected)."}`;
  $("dot").classList.toggle("stale", Date.now() - live.at > 5 * 60000);
  // a job step that failed in the last run (moves, learning, alerts): say so instead of showing stale numbers silently
  const bad = Object.values(live.health || {}).filter(h => !h.ok);
  $("health").innerHTML = (offlineSince != null ? offlineBanner(offlineSince) : "") + (bad.length ? `<div class="banner" style="background:var(--riskbg);color:var(--risk)">⚠ Last update: ${bad.map(h => esc(h.step)).join(", ")} failed (${esc(new Date(bad[0].at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}). Those numbers may be out of date.</div>` : "");
}

// ---- head to head: both lineups slot by slot, with what each slot holds and what's left ----------
const WD = d => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short" });
const STAB = { Questionable: "Q", Doubtful: "D", Probable: "P", "Day-To-Day": "DTD", Suspended: "SUSP" };
function h2hCell(s, side, mine) {
  if (!s || !s.pid || s.pid === "0") return `<div class="cell ${side} s-empty"><div class="n1">(empty)</div><div class="n2">–</div><div class="n3">scores 0</div></div>`;
  const g = s.game, gd = g?.date ? `${WD(g.date)}${g.opp ? ` vs ${esc(g.opp)}` : ""}` : "";
  const left = s.left || [], nx = left[0];
  const nxt = nx ? `${WD(nx.date)}${nx.opp ? ` vs ${esc(nx.opp)}` : ""}${nx.q != null && nx.q < 0.5 ? ` (${Math.round(nx.q * 100)}%)` : ""}` : "";
  const leftTxt = left.length ? `${left.length} left · next ${nxt}` : "no games left";
  const st = s.status ? `<span class="chipq" title="${esc(s.status)}">${esc(STAB[s.status] || s.status)}</span>` : "";
  let cls = "s-none", l2, l3, tip = "";
  if (s.st === "locked") {
    cls = "s-locked"; l2 = `🔒 ${g ? r1(g.fp) : "?"}`;
    l3 = `${gd}${gd ? " · " : ""}${s.lockSource === "sleeper" ? "Sleeper" : s.lockSource === "manual" ? "marked" : "est."}`;
    tip = `Locked${gd ? ` on ${gd}` : ""}: this score is final for the slot (${s.lockSource === "sleeper" ? "Sleeper's lock record" : s.lockSource === "manual" ? "you marked it" : "read from his slot score"}).`;
  } else if (s.st === "live") {
    cls = "s-live"; l2 = `● ${r1(s.score ?? g?.fp ?? 0)} live`;
    l3 = mine && s.today?.keepBar > 0.05 ? `keep if ≥ ${r1(s.today.keepBar)}` : `${g?.opp ? `vs ${esc(g.opp)} · ` : ""}${left.length} after`;
    tip = "Game in progress.";
  } else if (s.kept || (s.st === "open" && !left.length)) {
    cls = "s-kept"; l2 = `${r1(g.fp)} final`; l3 = `${gd} · done`;
    tip = "No games left: this score counts as is.";
  } else if (s.st === "open" || s.st === "confirm") {
    cls = "s-open"; l2 = `${r1(g.fp)} <span style="font-weight:400">${mine ? (s.action === "lock" ? "· lock" : s.action === "pass" ? "· wait" : "· check") : "· open"}</span>`;
    l3 = `${gd} · ${left.length} left`;
    tip = mine ? s.detail : `Could still lock ${r1(g.fp)} (${gd}) or wait: ${leftTxt}.`;
  } else if (s.st === "bench" || s.st === "moved") {
    cls = "s-gone"; l2 = g ? r1(g.fp) : "–"; l3 = s.st === "bench" ? "bench game · can't lock" : "benched · can't lock";
    tip = `${leftTxt}`;
  } else {
    l2 = nx ? `next ${nxt}` : "no games"; l3 = left.length ? `${left.length} game${left.length > 1 ? "s" : ""} left` : "slot may score 0";
  }
  return `<div class="cell ${side} ${cls}" title="${esc(tip || s.detail || "")}"><div class="n1">${side === "them" ? st : ""}${esc(s.name)}${side === "me" ? st : ""}</div><div class="n2">${l2}</div><div class="n3">${l3}</div></div>`;
}
function renderMatchup(c, oppOwner) {
  const el = $("h2h"); if (!el) return;
  const A = c.plan, B = c.oppPlan, me = base.users[USER] || "You", them = base.users[oppOwner] || "Opponent";
  if (!B) { el.innerHTML = `<div class="box"><div class="row"><span class="pos">No opponent this week.</span></div></div>`; return; }
  const today = etToday();
  const facts = P => {
    const banked = P.slots.filter(s => s.st === "locked" || s.kept).reduce((a, s) => a + (s.game?.fp || 0), 0);
    const ti = P.days.indexOf(today);
    return { locked: P.slots.filter(s => s.st === "locked").length, banked, n: P.slots.length,
      live: P.slots.filter(s => s.st === "live").length,
      left: P.grid.reduce((a, r) => a + (r.left || 0), 0),
      todayN: ti < 0 ? 0 : P.grid.filter(r => r.cells[ti] && r.cells[ti].kind !== "played").length };
  };
  const fa = facts(A), fb = facts(B), wp = A.outlook.winProb;
  const pctS = p => p == null ? "–" : p < 0.01 ? "<1%" : p > 0.99 ? ">99%" : Math.round(p * 100) + "%";
  const fr = (k, a, b) => `<span>${a}</span><span class="k">${k}</span><span class="r">${b}</span>`;
  let html = `<div class="h2h-sum"><div class="side"><div class="who">${esc(me)} · now</div><div class="big">${lockedTotal(A).toFixed(1)}</div></div>` +
    `<div class="mid"><span class="wp">${pctS(wp)}</span><br>win chance</div>` +
    `<div class="side r"><div class="who">${esc(them)} · now</div><div class="big">${lockedTotal(B).toFixed(1)}</div></div>` +
    (wp != null ? `<div class="wpbar" title="Your win chance"><i style="width:${Math.round(wp * 100)}%"></i></div>` : "") +
    `<div class="facts">${fr("projected final", r1(A.outlook.mean), r1(B.outlook.mean))}${fr("slots locked", `${fa.locked}/${fa.n}`, `${fb.locked}/${fb.n}`)}` +
    `${fr("banked points", r1(fa.banked), r1(fb.banked))}${fr("live now", fa.live, fb.live)}${fr("games left (roster)", fa.left, fb.left)}${fr("playing today", fa.todayN, fb.todayN)}</div></div>`;
  html += `<div class="h2h"><div class="hd">${esc(me)}</div><div class="hd" style="text-align:center">slot</div><div class="hd r">${esc(them)}</div>`;
  A.slots.forEach((s, i) => {
    const o = B.slots[i], d = (s.ev || 0) - (o?.ev || 0);
    const edge = Math.abs(d) < 1 ? `<span class="edge even">even</span>` : `<span class="edge ${d > 0 ? "up" : "down"}">${d > 0 ? "+" : "−"}${Math.round(Math.abs(d))}</span>`;
    html += h2hCell(s, "me", true) + `<div class="slotc" title="Projected slot total: you ${r1(s.ev || 0)}, them ${r1(o?.ev || 0)}"><b>${esc(s.slot)}</b>${edge}</div>` + h2hCell(o, "them", false);
  });
  html += `</div><div class="legend"><span><i style="background:var(--lockbg);border-color:var(--lock)"></i>locked</span><span><i style="border-color:var(--risk)"></i>live</span>` +
    `<span><i style="border-color:var(--pass)"></i>score that can still be locked</span><span><i style="background:var(--chip)"></i>no game yet</span><span>±N = projected slot edge (yours − theirs)</span></div>`;
  const sl = live.sleeperLocks;
  html += `<p class="foot" style="margin-top:8px">${sl?.status === "ok" ? "Locks for both teams come from Sleeper's lock record (checked every minute)." : "Sleeper's lock feed is unavailable: your locks come from your marks, theirs are read from their slot scores."} Projected totals use the same engine as the Locks tab; for the opponent it assumes they lock the way real managers in other Lock-In leagues do.</p>`;
  el.innerHTML = html;
}

// ---- trade assistant ------------------------------------------------------------------------------
// trades are judged in expected wins: this week's win chance + points per week for the rest of the season, converted
// at WINS_PER_SCORE / (typical weekly score) wins per point per week (measured on 1,155 Lock-In matchups)
const pct = v => `${v >= 0 ? "+" : ""}${Math.round(v * 1000) / 10}%`;
const wins = v => `${v >= 0 ? "+" : ""}${(Math.round(v * 100) / 100).toFixed(2)}`;
function tradeLines(x) {
  const wk = x.winsWeekMe != null && (Math.abs(x.myWeek) >= 0.5 || Math.abs(x.winsWeekMe) >= 0.005)
    ? `This week: ${x.myWeek >= 0 ? "+" : ""}${r1(x.myWeek)} expected pts for you (win chance ${pct(x.winsWeekMe)}). ` : "";
  const ros = `Rest of season: ${x.dm >= 0 ? "+" : ""}${r1(x.dm)}/week (${wins(x.winsRosMe)} wins).`;
  const them = x.theirP != null ? ` Them: ${x.dt >= 0 ? "+" : ""}${r1(x.dt)}/week after this week` +
    (Math.abs(x.theirWeek) >= 0.5 ? `, ${x.theirWeek >= 0 ? "+" : ""}${r1(x.theirWeek)} pts this week with a ${Math.round(x.theirP * 100)}% chance to win it (${pct(x.winsWeekThem)})` : "") + "." : "";
  const drops = (x.myDrop || []).length || (x.thDrop || []).length
    ? ` Roster spots: ${[(x.myDrop || []).length ? `you drop ${x.myDrop.map(esc).join(", ")}` : "", (x.thDrop || []).length ? `they drop ${x.thDrop.map(esc).join(", ")}` : ""].filter(Boolean).join("; ")}.` : "";
  return wk + ros + them + drops;
}
let tradeSel = { give: new Set(), get: new Set(), partner: null };
function renderTrades(c) {
  const { book, mine, valuer } = c;
  const others = live.rosters.filter(r => r.roster_id !== mine.roster_id);
  const sel = $("partner");
  if (!sel.options.length) {
    sel.innerHTML = others.map(r => `<option value="${r.roster_id}">${esc(base.users[r.owner_id] || "Team " + r.roster_id)}</option>`).join("");
    sel.onchange = () => { tradeSel = { give: new Set(), get: new Set(), partner: +sel.value }; render(); };
  }
  tradeSel.partner ||= +sel.value;
  const them = others.find(r => r.roster_id === tradeSel.partner);
  const list = (r, side) => `<h3>${side === "give" ? "You give" : "You get"}</h3>` + [...(r.players || [])].sort((a, b) => valuer.perWeek(b) - valuer.perWeek(a))
    .map(p => `<label><input type="checkbox" data-side="${side}" value="${p}" ${tradeSel[side].has(p) ? "checked" : ""}>${esc(book.name(p))} <span class="pos">${esc(book.pos(p).join("/"))}</span><span class="v" title="Lock-in value per remaining week (his schedule, volatility and health)">${r1(valuer.perWeek(p))}</span></label>`).join("");
  $("give").innerHTML = list(mine, "give"); $("get").innerHTML = list(them, "get");
  document.querySelectorAll("input[data-side]").forEach(el => el.onchange = () => { tradeSel[el.dataset.side][el.checked ? "add" : "delete"](el.value); render(); });
  const swap = (roster, out, inn) => roster.filter(p => !out.has(p)).concat([...inn]);
  const myB = valuer.team(mine.players, true), thB = valuer.team(them.players, true);
  if (tradeSel.give.size || tradeSel.get.size) {
    const myA = valuer.team(swap(mine.players, tradeSel.give, tradeSel.get), true), thA = valuer.team(swap(them.players, tradeSel.get, tradeSel.give), true);
    const dm = myA - myB, dt = thA - thB;
    const T = set => [...set].reduce((a, p) => a + valuer.tradeValue(p), 0), mg = T(tradeSel.give), mt = T(tradeSel.get);
    const fair = mt === 0 ? 1 : mg / mt;
    // this week for you: expected points of the open slots with the new roster (locked slots stay yours; incoming
    // players count only games after the league's trade review period), as a change in win chance
    const rd = +(base.league.settings?.trade_review_days || 0);
    const from = rd > 0 ? new Date(Date.parse(etToday() + "T12:00:00Z") + rd * 864e5).toISOString().slice(0, 10) : null;
    const myNew = swap(mine.players, tradeSel.give, tradeSel.get);
    const wkD = c.wp.weekTotal(myNew, { from, outgoing: [...tradeSel.give] }) - c.wp.weekTotal(mine.players);
    const o = c.basePlan.outlook, Phi = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));
    const sd = Math.sqrt(o.var + (o.opp?.var || 0) + 1), om = o.opp?.mean;
    const vsOpp = c.opp && them.roster_id === c.opp.roster_id;
    const wkP = om != null ? Phi((o.mean + wkD - om) / sd) - Phi((o.mean - om) / sd) : null;
    const S = (vals => vals[Math.floor(vals.length / 2)])(live.rosters.map(r => valuer.team(r.players || [])).sort((a, b) => a - b));
    const rosW = dm * valuer.discSum * WINS_PER_SCORE / S;
    $("verdict2").innerHTML = `This week: <b class="${wkD >= 0 ? "good" : "bad"}">${wkD >= 0 ? "+" : ""}${r1(wkD)}</b> expected pts for you` +
      (wkP != null ? ` (win chance ${pct(wkP)}${vsOpp ? "; they're your opponent this week, so their side moves too, not counted here" : ""})` : "") +
      `${rd ? ` · trades take ${rd} day${rd > 1 ? "s" : ""} to go through in your league` : ""}. Total: <b>${wins(rosW + (wkP || 0))}</b> expected wins (${wins(rosW)} rest of season).`;
    $("verdict").innerHTML = `Your team: <b class="${dm >= 0 ? "good" : "bad"}">${dm >= 0 ? "+" : ""}${r1(dm)}</b> locked pts per week, rest of season · theirs: <b class="${dt >= 0 ? "good" : "bad"}">${dt >= 0 ? "+" : ""}${r1(dt)}</b>. ` +
      (dm > 0 && dt >= 0 ? "Helps both of you." : dm > 0 ? "Good for you, but it makes their lineup worse." : "This makes your team worse.") +
      ` Market value (above waiver level, stars weighted up): you give ${r1(mg)}, you get ${r1(mt)}` +
      (fair < 0.9 ? " — <b class=\"bad\">lopsided, they'll likely decline</b>." : fair > 1.3 ? " — you're overpaying." : " — fair.");
  } else { $("verdict").textContent = ""; $("verdict2").textContent = ""; }
  const sug = live.moves?.trades || [];
  $("ideas").innerHTML = `<tr><th>With</th><th>You give</th><th>You get</th><th title="expected wins: this week's win chance + rest of season">You (wins)</th><th>This week</th><th>Them (wins)</th><th></th></tr>` +
    sug.map((x, i) => `<tr><td>${esc(x.partner)}</td><td>${x.giveNames.map(esc).join(" + ")}</td><td>${x.getNames.map(esc).join(" + ")}</td><td class="n good">${x.winsMe != null ? wins(x.winsMe) : "+" + r1(x.dm)}</td><td class="n">${x.winsWeekMe != null ? pct(x.winsWeekMe) : ""}</td><td class="n">${x.winsThem != null ? wins(x.winsThem) : "+" + r1(x.dt)}</td><td><button data-loadtrade="${i}">Load</button></td></tr>`).join("") ||
    `<tr><td colspan="7" class="pos">No trades found that help both sides right now.</td></tr>`;
}

function renderIR(ir) {
  const sg = v => (v >= 0 ? "+" : "") + r1(v);
  const card = x => {
    // Nov 29: releasing him is one of the rows (Ryan: consider dropping the returning player himself), always shown
    const b = x.best, self = x.options.find(o => o.release);
    const shown = x.options.slice(0, 6); if (self && !shown.includes(self)) shown.push(self);
    const who = o => o.release ? `${esc(o.dropName)} himself <span class="pos">(release him) ${r1(o.value)}/wk</span>`
      : o.drop ? `${esc(o.dropName)} <span class="pos">${r1(o.value)}/wk</span>${o.protected ? ' <span class="pos">(score banked this week)</span>' : ""}`
      : `Nobody <span class="pos">(open roster spot)</span>`;
    const rows = shown.map(o => `<tr${o === b ? ' class="good"' : ""}><td>${who(o)}</td><td class="n">${sg(o.weekGain)}</td><td class="n">${sg(o.rosGain)}</td><td class="n"><b>${sg(o.gain)}</b></td></tr>`).join("");
    const top = x.options.find(o => !o.release && !o.protected);
    const verdict = x.call === "activate"
      ? `Activate him and ${b.drop ? `drop <b>${esc(b.dropName)}</b>` : "use your open roster spot"}: ${sg(b.gain)} points over the rest of the season (${sg(b.weekGain)} this week, ${sg(b.rosGain)}/week after).${Math.abs(b.rosGain) < b.noise ? ` The per-week gain is inside the projections' uncertainty (±${r1(b.noise)}), so it's close.` : ""}`
      : top && top.gain > 0
        ? `Release him: he's worth less per week (${r1(x.perWeek)}) than anyone you could drop, and the best swap (for ${esc(top.dropName)}, ${sg(top.gain)}) isn't a clear gain.`
        : `Release him: no drop beats keeping your current roster.`;
    return `<div class="slot lock"><div class="top"><span><span class="nm">${esc(x.name)}</span> <span class="pos">on IR, now ${esc(x.status)} · ${r1(x.perWeek)}/week</span></span><span class="tag">${x.call === "activate" ? "activate" : "release"}</span></div>` +
      `<p>${verdict} Sleeper blocks adds and trades while he sits on IR healthy.</p>` +
      `<div class="wrap"><table><tr><th>Drop</th><th>This week</th><th>Per week after</th><th>Season total</th></tr>${rows}</table></div></div>`;
  };
  $("ir").innerHTML = ir.activate.map(card).join("") + ir.toIR.map(x => `<div class="slot start"><div class="top"><span class="nm">${esc(x.name)}</span><span class="tag">to IR</span></div><p>${esc(x.name)} is ${esc(x.status)} and an IR spot is open: move him there to free a roster spot.</p></div>`).join("")
    || `<div class="box"><div class="row"><span class="pos">Nothing to do: nobody healthy on IR, and no Out player needs an open IR spot.</span></div></div>`;
}
function renderMoves() {
  const m = live.moves || { adds: [], trades: [] };
  $("movesmeta").textContent = m.generated ? `Suggestions updated ${new Date(m.generated).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}; refreshed every 15 minutes.` : "";
  $("adds").innerHTML = (m.adds || []).length ? m.adds.map(x => `<div class="slot lock"><div class="top"><span><span class="nm">Add ${esc(x.name)}</span> <span class="pos">${esc(x.team)} ${esc(x.pos)}</span></span><span class="tag">${usesFaab(base.league.settings, live.rosters) ? `bid $${x.bid}` : "waiver claim"}</span></div>` +
      `<p>Drop <b>${esc(x.dropName)}</b>. ${x.weekGain != null ? `+${r1(x.weekGain)} locked pts this week, ${x.rosGain >= 0 ? "+" : ""}${r1(x.rosGain)}/week after${x.line ? ` (games above ${r1(x.line)}, your lock line)` : ""}` : `Team +${r1(x.gain)}`} · ${r1(x.fpg)} FP/G · ${x.left} games left this week${x.experts ? ` · ${Math.round(x.experts.bull_share * 100)}% of experts say add` : ""}${x.trend ? ` · ${x.trend.toLocaleString()} adds in 24h` : ""}</p>` +
      ((x.uncertain || []).length ? `<p class="bad">Value uncertain: ${x.uncertain.map(esc).join(", ")} ${x.uncertain.length > 1 ? "are" : "is"} out long-term with no reported return timeline.</p>` : "") + (x.reason ? `<p><i>${esc(x.reason)}</i></p>` : "") + `</div>`).join("")
    : `<div class="box"><div class="row"><span class="pos">No add/drop improves your team right now.</span></div></div>`;
  $("trades2").innerHTML = (m.trades || []).length ? m.trades.map((x, i) => `<div class="slot start"><div class="top"><span class="nm">${esc(x.partner)}</span><span class="tag">${x.winsMe != null ? `${wins(x.winsMe)} wins you / ${wins(x.winsThem)} them` : `+${r1(x.dm)} you / +${r1(x.dt)} them`}</span></div>` +
      `<p>Give <b>${x.giveNames.map(esc).join(" + ")}</b>, get <b>${x.getNames.map(esc).join(" + ")}</b></p>` +
      (x.winsMe != null ? `<p>${tradeLines(x)}</p>` : "") +
      ((x.theirFit || []).length ? `<p class="pos">For them: ${x.theirFit.map(f => `${esc(f.inName)} takes their ${esc(f.slot)} spot from ${esc(f.outName)} (${f.gain >= 0 ? "+" : ""}${r1(f.gain)}/wk)`).join("; ")}</p>` : "") +
      ((x.myFit || []).length ? `<p class="pos">For you: ${x.myFit.map(f => `${esc(f.inName)} replaces ${esc(f.outName)} at ${esc(f.slot)} (${f.gain >= 0 ? "+" : ""}${r1(f.gain)}/wk)`).join("; ")}</p>` : "") + ((x.uncertain || []).length ? `<p class="bad">Value uncertain: ${x.uncertain.map(esc).join(", ")} ${x.uncertain.length > 1 ? "are" : "is"} out long-term with no reported return timeline.</p>` : "") + (x.reason ? `<p><i>${esc(x.reason)}</i></p>` : "") +
      `<div class="acts"><button data-loadtrade="${i}">Open in trade builder</button></div></div>`).join("")
    : `<div class="box"><div class="row"><span class="pos">No trades found that help both sides right now.</span></div></div>`;
}

// ---- research: every player, every game left this week -------------------------------------------
const riskOf = (book, p) => { const g = book.done(p); if (g.length < 4) return ["–", ""];
  const m = g.reduce((a, x) => a + x.fp, 0) / g.length, cv = Math.sqrt(g.reduce((a, x) => a + (x.fp - m) ** 2, 0) / g.length) / Math.max(m, 1);
  return cv < 0.22 ? ["steady", "safe floor"] : cv < 0.32 ? ["balanced", ""] : ["boom/bust", "big ceiling, low floor"]; };
function researchRows(c, roster, who) {
  const { book, wp } = c, trends = Object.fromEntries((live.insights?.trends || []).map(t => [t.pid, t]));
  const takes = live.claims?.takes || {};
  const takeCell = p => (takes[p] || []).slice(0, 2).map(t => `<div class="take"><span class="chip ${t.lean === "up" ? "up" : t.lean === "down" ? "down" : ""}">${t.lean === "up" ? "▲" : t.lean === "down" ? "▼" : "•"}</span> ${esc(t.take)} <a class="pos" href="${esc(t.link)}" target="_blank" rel="noopener">${esc(t.expert)}</a></div>`).join("") || '<span class="pos">–</span>';
  const rows = [];
  for (const p of roster.players || []) {
    const ups = wp.upcoming(p);
    const [risk, riskWhy] = riskOf(book, p), tr = trends[p];
    if (!ups.length) { rows.push(`<tr><td>${esc(book.name(p))}${book.status(p) ? `<span class="st">${esc(book.status(p))}</span>` : ""}</td><td class="pos">${esc(book.pos(p).join("/"))}</td><td colspan="6" class="pos">no games left this week</td><td style="white-space:normal;min-width:220px">${takeCell(p)}</td></tr>`); continue; }
    ups.forEach((g, k) => {
      const cx = book.ctx?.[`${p}|${g.date}`], rw = book.proj[`${p}|${g.date}`], mdl = book.baseline(p);
      const [lo, hi] = range80(g.Q || base.Q, g.mu);
      const chips = (cx?.parts || []).map(x => `<span class="chip ${x.f >= 1 ? "up" : "down"}" title="${esc(x.why)}">${esc(x.k)} ${x.f >= 1 ? "+" : ""}${Math.round((x.f - 1) * 100)}%</span>`).join(" ");
      const us = live.usage?.[p]?.[g.date], uChip = us && Math.abs(us[0] - 1) >= 0.02 ? ` <span class="chip ${us[0] >= 1 ? "up" : "down"}" title="${esc((us[1] || []).join("; ") || "teammates out")}">usage ${us[0] >= 1 ? "+" : ""}${Math.round((us[0] - 1) * 100)}%</span>` : "";
      // Nov 28: teammates out -> minutes (app/absence.py), and the upside bucket it puts the game in (app/upside.py)
      const ab = live.absence?.[p]?.[g.date], sb = book.situB(p, g.date);
      const aChip = ab && Math.abs(ab[0] - 1) >= 0.05 ? ` <span class="chip ${ab[0] >= 1 ? "up" : "down"}" title="${esc((ab[1] || []).join("; ") || "teammates out")}${ab[2] ? ` (about ${Math.round(ab[2])} min vs his usual ${Math.round(ab[3])})` : ""}">minutes ${ab[0] >= 1 ? "+" : ""}${Math.round((ab[0] - 1) * 100)}%</span>` : "";
      const sChip = sb != null && sb >= 3 ? ` <span class="chip up" title="Games like this (teammates out, ${sb >= 4 ? "35" : "20"}%+ more minutes) have gone 1.5x their projection far more often than usual">▲ upside</span>` : "";
      rows.push(`<tr><td>${k ? "" : esc(book.name(p))}${!k && book.status(p) ? `<span class="st">${esc(book.status(p))}</span>` : ""}${!k && tr ? ` <span class="chip ${tr.dir === "up" ? "up" : "down"}" title="${esc(tr.why)}">${tr.dir === "up" ? "▲" : "▼"} role</span>` : ""}</td>` +
        `<td class="pos">${k ? "" : esc(book.pos(p).join("/"))}</td><td>${esc(day(g.date))} ${g.b2b ? '<span class="pos">b2b</span>' : ""} <span class="pos">vs ${esc(g.opp)}${g.tip ? " · " + esc(tipTime(g.tip)) : ""}</span></td>` +
        `<td class="n"><b>${r1(g.mu)}</b></td><td class="n pos">${rw ? r1(rw) : "–"} / ${r1(mdl)} / ${cx ? r1(mdl * cx.f) : "–"}</td><td class="n">${lo}–${hi}</td>` +
        `<td style="white-space:normal">${chips || uChip || aChip || sChip ? chips + uChip + aChip + sChip : '<span class="pos">neutral</span>'}</td><td class="pos" title="${esc((live.avail?.players?.[p]?.basis ? "Play chance: " + live.avail.players[p].basis + ". " : "") + riskWhy)}">${k ? "" : risk} · ${Math.round(g.q * 100)}%${!k && live.avail?.players?.[p]?.timeline ? " ⏱" : ""}</td>` +
        `<td style="white-space:normal;min-width:220px">${k ? "" : takeCell(p)}</td></tr>`);
    });
  }
  return `<tr><th>${esc(who)}</th><th>Pos</th><th>Game</th><th>Proj</th><th>RotoWire / model / matchup</th><th>Range (10–90%)</th><th>Matchup factors (hover for why)</th><th>Profile · plays</th><th>What experts say</th></tr>` + rows.join("");
}
function renderResearch(c) {
  $("research").innerHTML = researchRows(c, c.mine, "Your players");
  const oppRoster = c.opp && live.rosters.find(r => r.roster_id === c.opp.roster_id);
  $("research_opp").innerHTML = oppRoster ? researchRows(c, oppRoster, "Opponent's players") : "";
}

// ---- insights ----------------------------------------------------------------------------------------
function renderOthers() {
  const o = live.others;
  if (!o || !o.starter_weeks) { $("others").innerHTML = `<div class="row"><span class="pos">${o ? `Collecting: ${o.candidates || 0} candidate leagues, ${o.verified?.lock_in || 0} verified Lock-In so far. Results appear after the first finished week with a lineup record for every game day (week 2 on)${o.unchecked_starter_weeks ? `; ${o.unchecked_starter_weeks.toLocaleString()} starter-weeks from earlier weeks can't be compared fairly` : ""}.` : "Not collected yet."}</span></div>`; return; }
  const e = o.engine_minus_manager, b = o.best_scale;
  $("others").innerHTML =
    `<div class="row"><span>${o.verified.lock_in} verified Lock-In leagues · ${o.starter_weeks.toLocaleString()} lineup-checked starter-weeks (${(o.player_weeks || 0).toLocaleString()} NBA player-weeks)</span></div>` +
    `<div class="row"><span>The engine's lock rule on the same players' games vs what managers ended with: <b>${e.mean_pct_of_proj >= 0 ? "+" : ""}${e.mean_pct_of_proj}%</b> of the player's projection per slot (95% CI ${e.ci95[0]} to ${e.ci95[1]}%); same result ${Math.round(e.share_same * 100)}% of the time.</span></div>` +
    `<div class="row"><span>Bar check (replaying every player-week): best scale ×${b.scale} = ${b.vs_current >= 0 ? "+" : ""}${b.vs_current}% of projection per slot vs the current bar${b.scale === 1 ? " (the current bar is the best tested)" : ` (95% CI ${b.ci95_vs_current[0]} to ${b.ci95_vs_current[1]}%)`}.</span></div>` +
    `<div class="row"><span class="pos">How often managers lock, by score vs his own wait value (games the player was in their lineup): ${(o.lock_rate_eligible || []).map(r => `${r.score_vs_bar}: ${Math.round(r.lock_rate * 100)}% (n=${r.n})`).join(" · ")}</span></div>` +
    `<div class="row"><span class="pos">${o.opponent_model_ready ? "Your opponent's outlook uses these real lock rates." : `Opponent model: waiting for enough lineup-checked decisions (${o.eligible_points || 0} so far); until then the opponent is assumed to lock like the engine.`}</span></div>`;
}
// Nightly trainer's log (app/train.py via learning.json): what changed, when, and the evidence (Nov 27)
const LEARN_EVENT = { promoted: ["Updated", "up"], reverted: ["Rolled back", "down"], "kept after watch": ["Confirmed", ""], "kept current": ["Checked, no change", ""], skipped: ["Waiting for data", ""] };
function renderLearned(ln) {
  const head = `<div class="row"><span class="pos">Every night each model is refit and tested on recent games it never saw. A new version goes live only if it is clearly better, then the old one is graded alongside it for 7 days and comes back automatically if the new one does worse.</span></div>`;
  if (!ln) return head + `<div class="row"><span class="pos">The first nightly run hasn't happened yet.</span></div>`;
  if (ln.enabled === false) return head + `<div class="row"><span class="pos">Learning is switched off (repository variable LEARNING = off): the factory numbers are in use.</span></div>`;
  const watch = Object.values(ln.models || {}).filter(m => m.status === "watching");
  return head + watch.map(m => `<div class="row"><span>Watching: <b>${esc(m.title || "")}</b> (live since ${esc(m.since)})</span><span class="pos">until ${esc(m.watch_until)}</span></div>`).join("") +
    ((ln.log || []).slice(0, 12).map(e => { const [w, cls] = LEARN_EVENT[e.event] || [e.event, ""];
      return `<div class="row"><span><span class="chip ${cls}">${esc(w)}</span> <b>${esc(e.title || e.model)}</b><br><span class="pos">${esc(e.why)}</span></span><span class="pos">${esc(new Date(e.at).toLocaleDateString())}</span></div>`; }).join("") ||
     `<div class="row"><span class="pos">No training runs logged yet.</span></div>`);
}
function renderInsights(c) {
  renderOthers();
  const ins = live.insights || {}, lr = live.learning || {}, mine = new Set(c.mine.players || []);
  const ol = c.plan.outlook;
  $("outlook").innerHTML = ol?.opp ? `<div class="row"><span>Projected final — you: <b>${r1(ol.mean)}</b> (80% range ${Math.round(ol.mean - 1.28 * ol.sd)}–${Math.round(ol.mean + 1.28 * ol.sd)}) · opponent: <b>${r1(ol.opp.mean)}</b> (${Math.round(ol.opp.mean - 1.28 * Math.sqrt(ol.opp.var))}–${Math.round(ol.opp.mean + 1.28 * Math.sqrt(ol.opp.var))})</span><span><b>${ol.winProb < 0.01 ? "<1%" : ol.winProb > 0.99 ? ">99%" : Math.round(ol.winProb * 100) + "%"}</b> win chance</span></div>` +
    `<div class="row"><span class="pos">Projected final = locked games + the rest of live games' projections + the expected value of each open slot (from the lock plan). Win chance = how often your final beats theirs given both ranges.</span></div>` +
    (live.winprob?.matchups ? `<div class="row"><span class="pos">Win-chance check, every matchup in the league, graded at week's end (${live.winprob.matchups} matchups; one prediction per stage of the week): ${Object.entries(live.winprob.by_stage).map(([s, v]) => `${s}: Brier ${v.brier} (0.25 = coin flip), ${Object.entries(v.favorite_by_bin).map(([k, b]) => `${k} favorite won ${b.won}% (n=${b.n})`).join(", ")}`).join(" · ")}</span></div>` : `<div class="row"><span class="pos">Win-chance check: logging every matchup at the start, middle and end of each week; graded after the week ends.</span></div>`) +
    `<div class="row"><span class="pos">Lock calls compare your win chance if you lock vs wait. When they differ by 2+ points, the matchup decides: protect a lead with safe locks, chase upside when behind.</span></div>` : `<div class="row"><span class="pos">No matchup found.</span></div>`;
  $("learned").innerHTML = renderLearned(lr.learned);
  $("why").innerHTML = (ins.notes || []).map(n => `<div class="row"><span><b>${esc(n.player)}</b> <span class="pos">${esc(n.date)}</span> — ${esc(n.text)}</span><span class="chip ${n.tag === "signal" ? "up" : ""}">${esc(n.tag)}</span></div>`).join("") ||
    `<div class="row"><span class="pos">Notes appear after games finish, for any game that lands well above or below its projection.</span></div>`;
  $("trends").innerHTML = (ins.trends || []).slice(0, 25).map(t => `<div class="row"><span>${t.dir === "up" ? "▲" : "▼"} <b>${esc(t.player)}</b> <span class="pos">${esc(t.team)}</span> — ${esc(t.why)} · ${r1(t.fp4)} FP/G lately</span><span class="pos">${t.mine ? "your player" : t.rostered ? "rostered" : "free agent"}</span></div>`).join("") ||
    `<div class="row"><span class="pos">No clear minutes trends yet (needs 5+ games).</span></div>`;
  $("openings").innerHTML = (ins.openings || []).map(o => `<div class="row"><span><b>${esc(o.player)}</b> (${esc(o.team)}, ${esc(o.status)}, ${r1(o.min)} min) → ${o.gainers.map(g => `${esc(g.player)} +${r1(g.dfp)} FP${g.rostered ? "" : ' <span class="chip up">FA</span>'}${mine.has(g.pid) ? ' <span class="chip">yours</span>' : ""}`).join(", ")}</span><span class="pos">${esc(o.gainers[0]?.basis || "")}</span></div>`).join("") ||
    `<div class="row"><span class="pos">No major rotation players out right now.</span></div>`;
  $("scorecard").innerHTML = `<tr><th>Week</th><th>Calls graded</th><th>You followed</th><th>Right calls</th><th>Points saved</th><th>Points lost</th></tr>` +
    ((lr.weeks || []).map(w => `<tr><td>${w.week}</td><td class="n">${w.graded}/${w.calls}</td><td class="n">${w.followed}</td><td class="n">${w.good}</td><td class="n good">+${r1(w.points_saved)}</td><td class="n bad">−${r1(w.points_lost)}</td></tr>`).join("") ||
     `<tr><td colspan="6" class="pos">Calls are logged from now on and graded when each week is final.</td></tr>`);
  $("graded").innerHTML = (lr.graded || []).slice(0, 30).map(g => `<tr><td>${g.week}</td><td>${esc(g.slot)}</td><td>${g.kind === "move" ? `start ${esc(g.name)} over ${esc(g.replaces)}` : `${esc(g.call)} ${esc(g.name)} ${r1(g.score)}`}</td><td class="n">${g.final != null ? r1(g.final) : "–"}</td><td class="n">${g.cf != null ? r1(g.cf) : "–"}</td><td class="n ${g.regret <= 0 ? "good" : "bad"}">${g.regret <= 0 ? "+" + r1(-g.regret) : "−" + r1(g.regret)}</td><td class="pos">${g.followed ? "followed" : "overrode"}</td></tr>`).join("");
}

const consCell = pid => { const c = live.claims?.consensus?.[pid]; return c && c.bull_share != null ? `<span title="${c.n} call(s) in the last 7 days, weighted by each expert's record">${Math.round(c.bull_share * 100)}% add</span>` : "–"; };

// ---- news -------------------------------------------------------------------------------------------
function renderNews() {
  const n = live.news || { items: [], mine: [] };
  const ago = t => { const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
  $("mynews").innerHTML = n.mine.length ? n.mine.map(x => `<div class="row"><span><b>${esc(x.player || x.title)}</b> — ${esc(x.summary || x.title)}<br><span class="pos">${esc(x.means)}</span></span><span class="pos"><a href="${esc(x.link)}" target="_blank" rel="noopener">${esc(x.source)}</a> · ${ago(x.at)}</span></div>`).join("")
    : `<div class="row"><span class="pos">Nothing in the latest news changes your roster.</span></div>`;
  $("allnews").innerHTML = n.items.slice(0, 50).map(x => `<div class="row"><span>${x.player ? `<b>${esc(x.player)}</b> — ` : ""}${esc(x.summary || x.title)}${x.status && x.status !== "unknown" ? ` <span class="st">${esc(x.status)}</span>` : ""}</span><span class="pos"><a href="${esc(x.link)}" target="_blank" rel="noopener">${esc(x.source)}</a> · ${ago(x.at)}</span></div>`).join("")
    || `<div class="row"><span class="pos">No news collected yet.</span></div>`;
}

// ---- experts ----------------------------------------------------------------------------------------
const SRC_NAME = { rotowire: "RotoWire per-game projections (via Sleeper)", model: "Lock Desk model (season avg shrunk to last season)", ctx: "Lock Desk matchup model (model × opponent, pace, minutes, injuries, rest)", blend: "Blend the engine uses (weighted mix of the above)", usage: "Lock Desk usage model (model x teammates out, opponent rim protection)" };
function renderExperts() {
  const ex = base.experts, rows = ex.sources || [];
  const weeks = [...new Set(rows.flatMap(r => Object.keys(r.weekly || {})))].sort((a, b) => a - b);
  $("experts").innerHTML = `<tr><th>Source</th><th>Graded games</th><th>Avg miss (FP)</th><th>RMSE</th><th>Bias</th><th>Weight now</th>${weeks.map(w => `<th>Wk ${w}</th>`).join("")}</tr>` +
    (rows.map(r => `<tr><td>${esc(SRC_NAME[r.source] || r.source)}</td><td class="n">${r.games}</td><td class="n">${r1(r.mae)}</td><td class="n">${r1(r.rmse)}</td><td class="n">${r.bias > 0 ? "+" : ""}${r1(r.bias)}</td><td class="n">${r.weight != null ? Math.round(r.weight * 100) + "%" : "–"}</td>${weeks.map(w => `<td class="n">${r.weekly?.[w] != null ? r1(r.weekly[w]) : ""}</td>`).join("")}</tr>`).join("") ||
     `<tr><td colspan="6" class="pos">Grading starts with tonight's games: each source's projection is logged before tip and scored once the box score is in.</td></tr>`);
  const cl = live.claims || { experts: [], recent: [] };
  const sr = cl.sources || { rows: [] };
  $("sources").innerHTML = `<tr><th>Source</th><th>Type</th><th>Status</th><th>Newest item</th><th>Takes (7d)</th><th>Calls (7d)</th></tr>` +
    (sr.rows || []).sort((a, b) => (b.ok - a.ok) || (b.takes7 + b.calls7) - (a.takes7 + a.calls7)).map(r => `<tr><td><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name)}</a></td><td class="pos">${esc(r.role)}</td>` +
      `<td>${r.ok ? '<span class="good">active</span>' : `<span class="pos">${esc(r.why || "off")}</span>`}</td><td class="pos">${r.newest ? esc(new Date(r.newest).toLocaleDateString()) : "–"}</td><td class="n">${r.takes7 || 0}</td><td class="n">${r.calls7 || 0}</td></tr>`).join("");
  $("sourcesmeta").textContent = sr.checked ? `Sources re-checked ${new Date(sr.checked).toLocaleString()} (every 3 days): reachable, allowed by the site's robots.txt, recent, and NBA-focused.` : "";
  $("pundits").innerHTML = `<tr><th>Expert</th><th>Calls</th><th>Graded</th><th>Hit rate</th><th title="Hit rate minus what an average expert hits on the same kinds of calls">vs. average</th><th>Weight</th></tr>` +
    (cl.experts.map(e => `<tr><td>${esc(e.expert)}</td><td class="n">${e.calls}</td><td class="n">${e.graded}</td><td class="n">${e.hit_rate != null ? Math.round(e.hit_rate * 100) + "%" : "–"}</td><td class="n">${e.hit_rate != null && e.base_rate != null ? (e.hit_rate >= e.base_rate ? "+" : "") + Math.round((e.hit_rate - e.base_rate) * 100) + " pts" : "–"}</td><td class="n">${Math.round(e.weight * 100)}%</td></tr>`).join("") ||
     `<tr><td colspan="6" class="pos">No expert calls collected yet. They appear as advice articles are published and read.</td></tr>`);
  $("calls").innerHTML = `<tr><th>Date</th><th>Expert</th><th>Call</th><th>Player</th><th>Why</th><th>Result</th></tr>` +
    cl.recent.slice(0, 40).map(c => `<tr><td class="pos">${esc(c.date)}</td><td>${esc(c.expert)}</td><td>${esc(c.action)}</td><td>${esc(c.player)}</td><td class="pos" style="white-space:normal">${esc(c.reason)}</td><td class="n">${c.correct === true ? '<span class="good">right</span>' : c.correct === false ? '<span class="bad">wrong</span>' : "pending"}</td></tr>`).join("");
}

// ---- events + loop --------------------------------------------------------------------------------
document.addEventListener("change", e => {
  if (e.target.id === "biasr") { lockBias = Math.round(+e.target.value * 100) / 100; prefSet("lockBias", lockBias); render(); }
});
document.addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.t) { tab = b.dataset.t; document.querySelectorAll("#tabs button").forEach(x => x.classList.toggle("on", x === b)); document.querySelectorAll("section[data-p]").forEach(s => s.classList.toggle("hide", s.dataset.p !== tab)); return; }
  if (b.dataset.loadtrade != null) {
    const x = live.moves.trades[+b.dataset.loadtrade];
    tradeSel = { give: new Set(x.give), get: new Set(x.get), partner: x.roster_id };
    $("partner").value = String(x.roster_id);
    document.querySelector('#tabs button[data-t="trades"]').click(); render(); return;
  }
  if (b.dataset.whatif != null) {
    if (b.dataset.whatif === "*") whatIf = {};
    else if (!b.dataset.v) delete whatIf[b.dataset.whatif];
    else whatIf[b.dataset.whatif] = b.dataset.v;
    render(); return;
  }
  if (b.dataset.elig) { saveAnswer("elig", b.dataset.elig, b.dataset.v === "1"); render(); }
  if (b.dataset.lock) {           // which game too, so a lock holds even when Sleeper's servers disagree (Nov 1)
    saveAnswer(`locks_w${base.week}`, b.dataset.lock, true);
    if (b.dataset.date) saveAnswer(`locks_w${base.week}`, `${b.dataset.lock}|${b.dataset.date}`, true);
    render();
  }
  if (b.dataset.unlock) { saveAnswer(`locks_w${base.week}`, b.dataset.unlock, false); render(); }
});

async function tick(full) {
  offlineSince = null;
  try { if (full || !base) await loadBase(); await loadLive(); render(); }
  catch (err) {
    $("now").textContent = "Couldn't load live data: " + err.message; $("dot").classList.add("stale");
    if (!navigator.onLine || err instanceof TypeError) $("health").innerHTML = offlineBanner(live?.at ? +live.at : null);
  }
}
tick(true);
setInterval(() => tick(false), 60000);           // live data every minute
setInterval(() => tick(true), 30 * 60000);       // game logs / priors every 30 minutes
setInterval(() => { if (live) render(); }, 30000); // countdowns

// ---- home-screen app ------------------------------------------------------------------------------
// The installed app (Add to Home Screen) keeps its own storage, separate from the browser's, so the backend
// link has to be entered once inside it: ⚙ Backend -> paste the setup link (…#api=<url>&key=<key>).
$("refresh").onclick = () => tick(false);
$("setup").onclick = async () => {
  // already connected here: hand out this device's setup link (to paste into the home-screen app)
  if (API && KEY && confirm("This device is connected. Copy its setup link, to paste into the home-screen app or another device?")) {
    const link = `${location.origin}${location.pathname}#api=${encodeURIComponent(API)}&key=${encodeURIComponent(KEY)}`;
    try { await navigator.clipboard.writeText(link); alert("Setup link copied."); } catch { prompt("Copy this setup link:", link); }
    return;
  }
  const now = API ? `Connected to ${API}.` : "Not connected: answers are saved on this device only.";
  const v = prompt(`${now}\n\nPaste your setup link (the one ending in #api=…&key=…), or leave empty to keep the current setting:`, "");
  if (!v) return;
  const h = new URLSearchParams((v.includes("#") ? v.split("#")[1] : v).replace(/^#/, ""));
  if (!h.get("api")) { alert("That link has no api=… part."); return; }
  try { localStorage.setItem("lockdesk_api", h.get("api")); localStorage.setItem("lockdesk_key", h.get("key") || ""); } catch {}
  location.reload();
};
const standalone = window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
if (standalone && !API) {
  const b = document.createElement("div");
  b.className = "banner";
  b.textContent = "Home-screen app: tap ⚙ Backend once and paste your setup link, so lock answers sync with your other devices.";
  $("now").before(b);
}
// an app resumed from the background may show minutes-old data: refresh right away
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && base) tick(false); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
if (START_TAB) document.querySelector(`#tabs button[data-t="${CSS.escape(START_TAB)}"]`)?.click();
