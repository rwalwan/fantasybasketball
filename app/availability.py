"""Will he play? Per-game play probabilities for every injured/questionable player, through the end of the season.

Data, not guesses (app/data/availability_model.json):
  * Next game, by official designation: Probable 86.6%, Questionable 48.3%, Doubtful 4.2%, Out 0%
    (first official-report designation vs. minutes played, 2,007 player-games, 2026), blended with this season's
    graded games. Once the nightly trainer promotes them (M["first_game"], Nov 27), learned rates by status and games
    missed replace these for the next game, Out included (Out a day ahead played 42% after 0 missed games).
  * After that, the empirical return hazard: P(plays next game | has missed k straight), from 2021-24 box scores
    of top-150 players: 54% after 1 miss, 32% after 2, 27% after 3, ... about 15% per game after 9+.
  * A reported timeline beats both: if the latest injury news says "out 2-4 weeks", he is out until the early
    end, his return is spread evenly over the games in the window, and he is back after it. "At least a week"
    (no upper end) switches to the empirical hazard once the minimum has passed.
  * Once back: the historical healthy play rate by games ahead (94.4% next game, ~85% long run; rest days,
    new injuries), b2b handled by the engine.

Every prediction for a next game is logged and graded when the game is final (data/state/availability_log.json),
so the designation and hazard numbers can be checked against this league's own players as the season runs.
"""
import datetime as dt
import json
import os
import re
from zoneinfo import ZoneInfo

ROOT = os.path.join(os.path.dirname(__file__), "..")
STATE = os.path.join(ROOT, "data", "state")
M = json.load(open(os.path.join(os.path.dirname(__file__), "data", "availability_model.json")))
INJ = {"Out", "IR", "Suspended", "Doubtful", "Questionable", "GTD", "DTD", "Day-To-Day", "Probable", "PUP", "NA"}
OUTISH = {"Out", "IR", "Suspended", "PUP", "NA"}
# Sleeper's informal labels map to the closest official designation we have data for
DESIG = {"Probable": "Probable", "Questionable": "Questionable", "GTD": "Questionable", "DTD": "Questionable",
         "Day-To-Day": "Questionable", "Doubtful": "Doubtful"}


# Learned next-game rates by (status, games missed so far), promoted by the nightly trainer (app/train_models.py
# PlayFirst, Nov 27). run.py puts them in M["first_game"]; without them, Out is 0% and the designations use the
# self-calibrated pooled rates below.
FIRST_GROUP = {"Out": "Out", **DESIG}


def missed_bucket(missed):
    m = int(missed or 0)
    return "0" if m <= 0 else "1" if m == 1 else "2-3" if m <= 3 else "4+"


def first_game(st, missed, gameday):
    """Learned P(plays his next game) for a listed player, or None (no learned numbers for this status)."""
    L, g = M.get("first_game"), FIRST_GROUP.get(st)
    if not L or not g:
        return None
    v = ((L.get("gameday" if gameday else "ahead") or {}).get(g) or {}).get(missed_bucket(missed))
    return None if v is None else float(v)


def healthy_at(n):
    """P(an undesignated player plays a non-b2b game n games ahead) from the historical curve."""
    c = M["healthy_curve"]
    if n <= c["ahead"][0]:
        return c["q"][0]
    for i in range(1, len(c["ahead"])):
        if n <= c["ahead"][i]:
            a0, a1, q0, q1 = c["ahead"][i - 1], c["ahead"][i], c["q"][i - 1], c["q"][i]
            return q0 + (q1 - q0) * (n - a0) / (a1 - a0)
    return c["q"][-1]


def hazard(k):
    """P(plays the next game | has missed k straight games), k >= 1."""
    if k <= 8:
        return M["by_k"][k - 1]
    return M["k9_12"] if k <= 12 else M["k13_20"] if k <= 20 else M["k21p"]


def _load(name, dflt):
    try:
        return json.load(open(os.path.join(STATE, name)))
    except FileNotFoundError:          # missing = first run; a corrupt file must fail loudly, not be overwritten
        return dflt


ET = ZoneInfo("America/New_York")
DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
NOT_OUT = {"available", "probable", "questionable", "doubtful"}


def news_out(items, pid, team, dates, played):
    """(dates he's reported out for, report) from the latest single-game 'out' news ('Queta (rest) won't play in
    Monday's game'), or (set(), None). Sleeper's label can lag the team's report by hours (Nov 16: Queta still GTD
    at 58% two hours after the Celtics ruled him out). Only reports of 1-3 games count (longer ones are timelines);
    a newer available/probable/questionable/doubtful report cancels it. The games are the ones the report names by
    weekday, else the team's next ones from the report's (Eastern) date; with no weekday and a game he played on or
    after that date, the report is ambiguous and ignored."""
    rep = None
    for n in sorted((n for n in items if n.get("pid") == pid), key=lambda n: n.get("at", "")):
        if n.get("team") and team and n["team"] != team:
            continue
        g = n.get("games_out_estimate")
        if n.get("status") == "out" and isinstance(g, int) and 1 <= g <= 3:
            rep = n
        elif n.get("status") in NOT_OUT:
            rep = None
    if not rep:
        return set(), None
    d0 = dt.datetime.fromisoformat(rep["at"]).astimezone(ET).date()
    words = re.findall(r"(?i)\b(" + "|".join(DAYS) + r")\b", f"{rep.get('title', '')} {rep.get('text', '')}")
    later = [d for d in dates if d >= d0.isoformat()]
    if words:
        wd = DAYS.index(words[0].lower())
        later = [d for d in later if (dt.date.fromisoformat(d) - d0).days <= 6]
        first = next((i for i, d in enumerate(later) if dt.date.fromisoformat(d).weekday() == wd), None)
        if first is None:
            return set(), None
        later = later[first:]
    elif any(d >= d0.isoformat() for d in played):
        return set(), None
    return set(later[:rep["games_out_estimate"]]), rep


def build(book, meta, team_dates, today, is_final, pids):
    """{pid: {status, missed, timeline, basis, q: {date: prob}}} for injured players among `pids`."""
    timelines = _load("timelines.json", {})
    news = _load("news.json", [])
    out = {}
    for pid in pids:
        m = meta.get(pid) or {}
        team, st = m.get("team"), m.get("injury_status")
        tl = timelines.get(pid)
        if not team:
            continue
        played = [g[0] for g in book.done(pid)]
        # a timeline only applies if he hasn't played since it was reported
        if tl and played and played[-1] >= tl["at"][:10]:
            tl = None
        # 'day-to-day' (0-3 days) says less than the official game designation, which is measured (review 2, finding 2:
        # Markkanen's GTD 48% had become 94% from a day-to-day report)
        if tl and st in DESIG and tl.get("out_max_days") is not None and tl["out_max_days"] <= 3:
            tl = None
        dates = sorted(team_dates.get(team, {}))
        forced, rep = news_out(news, pid, team, dates, played)
        forced = {d for d in forced if d >= today and not is_final(d, team)}
        if st not in INJ and not tl and not forced:
            continue
        past = [d for d in dates if d < today and is_final(d, team)]
        last = played[-1] if played else None
        missed = len([d for d in past if last is None or d > last])
        # hurt before this season's games began (no games yet): count the absence from Sleeper's injury start date,
        # at the league's pace of 82 games per ~174 days, so a long-term injury isn't treated like a fresh one
        isd = m.get("injury_start_date")
        opener = last is None and st in OUTISH and past
        if opener and isd and isd < dates[0]:
            days_out = (dt.date.fromisoformat(today) - dt.date.fromisoformat(isd[:10])).days
            missed = max(missed, round(days_out * 82 / 174))
        elif opener:
            # out since opening night with no start date: these are long-term injuries (one-game rest/illness
            # absences don't start a season), so use the long-absence return rate (13+ games missed)
            missed = max(missed, 13)
        upcoming = [d for d in dates if d >= today and not is_final(d, team)]
        q, basis, rest = {}, None, False
        if tl and (tl.get("out_min_days") is not None):
            t0 = dt.date.fromisoformat(tl["at"][:10])
            e0 = (t0 + dt.timedelta(days=int(tl["out_min_days"]))).isoformat()
            e1 = (t0 + dt.timedelta(days=int(tl["out_max_days"]))).isoformat() if tl.get("out_max_days") is not None else None
            window = [d for d in upcoming if e0 <= d <= e1] if e1 else []
            S, k = 1.0, missed
            for j, d in enumerate(upcoming):
                if d < e0:
                    back = 0.0
                    k += 1
                elif e1 and d <= e1:
                    i = window.index(d) + 1
                    back = i / len(window)                     # return spread evenly across the reported window
                elif e1:
                    back = 1.0
                else:                                          # minimum passed, no upper end: empirical hazard
                    r = hazard(max(1, k))
                    S *= 1 - r
                    back = 1 - S
                    k += 1
                q[d] = round(back * healthy_at(j + 1), 3)
            basis = f"reported timeline ({tl.get('source')}, {tl['at'][:10]}): {tl.get('summary') or ''}".strip()
        else:
            S, k = 1.0, missed
            rest = rep is not None and (rep.get("kind") != "injury" or "rest" in f"{rep.get('title')} {rep.get('text')}".lower())
            for j, d in enumerate(upcoming):
                if d in forced:
                    q[d], S, k = 0.0, 1.0, max(k, 0) + 1
                    continue
                if rest and any(f < d for f in forced):                          # sat for rest: back at the healthy rate after it
                    q[d] = round(healthy_at(j + 1), 3)
                    continue
                lp = first_game(st, missed, d == today) if j == 0 else None
                if j == 0 and (st in DESIG or lp is not None):
                    # still carrying the label on game day is a different (higher) rate than the label a day or more
                    # ahead: review 3, finding 2. A learned rate by games missed wins when the trainer has promoted one
                    # (Nov 27: 'Out' a day ahead played 42% after 0 missed games, but was 0% here)
                    if lp is not None:
                        p = lp
                    else:
                        p = (M.get("designation_gameday") or M["designation"])[DESIG[st]] if d == today else M["designation"][DESIG[st]]
                    q[d] = round(p, 3)
                    S = 1 - p
                    k = max(k, 0) + 1
                    continue
                if j == 0 and st in OUTISH:
                    r = 0.0
                else:
                    r = hazard(max(1, k))
                S *= 1 - r                                     # S = still out
                q[d] = round((1 - S) * healthy_at(j + 1), 3)
                k += 1
            if st in DESIG or st in OUTISH:
                lp = first_game(st, missed, bool(upcoming) and upcoming[0] == today)
                first = lp if lp is not None else M["designation"].get(DESIG.get(st, ""), 0) if st in DESIG else 0
                basis = (f"{st}: next game {round(first * 100)}% "
                         + (f"(learned from graded games of players listed {st} after {missed} missed)" if lp is not None else "by designation")
                         + f", then the historical return rate after {missed} missed game(s)")
            else:
                basis = None
        if forced:
            for d in forced:
                q[d] = 0.0
            basis = (f"ruled out for {', '.join(sorted(forced))} ({rep.get('source')}, {rep['at'][:16]}): "
                     f"{rep.get('summary') or rep.get('title')}" + ("; back at the healthy rate after (rest)" if rest and not tl
                                                              else f"; then {basis}" if basis else ""))
        if q:
            # long absence, no reported timeline: the return curve is a population average, so say so on cards
            uncertain = st in OUTISH and not tl and missed >= 13
            if uncertain:
                basis = (basis or "") + "; long absence with no reported timeline: value uncertain"
            out[pid] = {"status": st, "missed": missed, "timeline": tl, "basis": basis, "q": q, "uncertain": uncertain,
                        "injury": {k: m.get(k) for k in ("injury_body_part", "injury_notes", "injury_start_date") if m.get(k)}}
    return out


def healthy_next(meta, team_dates, today, is_final, pids, skip):
    """{pid: (date, q)} next-game prediction for undesignated players, so the healthy curve is graded too."""
    out = {}
    for pid in pids:
        m = meta.get(pid) or {}
        team = m.get("team")
        if pid in skip or not team or m.get("injury_status"):
            continue
        dates = sorted(team_dates.get(team, {}))
        up = [d for d in dates if d >= today and not is_final(d, team)]
        if not up:
            continue
        prev = (dt.date.fromisoformat(up[0]) - dt.timedelta(days=1)).isoformat()
        b2b = prev in dates
        out[pid] = (up[0], round(healthy_at(1) * (M["b2b_factor"] if b2b else 1), 3), b2b)
    return out


def injury_absences(log, team_dates, meta):
    """{pid: {date}}: team games each player missed while listed injured (any Sleeper status), from the availability
    log. A record's `missed` is the team games he had missed in a row before that game, so one record covers the whole
    streak, and the newest record (always kept when the log is trimmed) covers a long absence (Dec 18, Duren)."""
    recs = list(log.get("graded", []))
    recs += [dict(r, date=k.split("|")[0], pid=k.split("|")[1]) for k, r in log.get("open", {}).items() if "|" in k]
    out = {}
    for r in recs:
        pid, d = r.get("pid"), r.get("date")
        team = (meta.get(pid) or {}).get("team")
        if r.get("status") is None or not team or not d:
            continue
        dates = sorted(team_dates.get(team, {}))
        if d not in dates:
            continue
        i, k = dates.index(d), int(r.get("missed") or 0)
        s = out.setdefault(pid, set())
        s.update(dates[max(0, i - k):i])
        if not r.get("played"):
            s.add(d)
    return out


def participation(meta, book, team_dates, is_final, injured, table):
    """{pid: factor} on the play chance of a healthy bench player who has been sitting (engine playProb): P(plays next)
    by how many of his team's last 5 games he played (research: 93% / 75% / 61% / 47% / 37% / 13% for 5..0), over
    the rate for 5 of 5. Rotation players (20+ min/game) are skipped: their missed games are injuries, not benchings.
    Dec 18 (Duren): a player back from injury on a minutes limit can average under 20 (28, 10 when he got hurt, 17 on
    return), and his 22 games out read as 1 of the last 5 played: every game he had left, all season, at 0.39x his
    play chance, so the IR card said to release him. Games he missed while listed injured (`injured`, from
    injury_absences) are not benchings, so the window is his team's last 5 final games he wasn't listed for."""
    part = {}
    for pid, m in meta.items():
        t, g = m.get("team"), book.done(pid)
        if not t or m.get("injury_status") or not g:
            continue
        if sum(x[2] or 0 for x in g) / len(g) >= 20:
            continue                                     # rotation player: missed games are injuries, not benchings
        played, hurt = {x[0] for x in g}, injured.get(pid, ())
        past = sorted(d for d in team_dates.get(t, {}) if is_final and is_final(d, t) and (d in played or d not in hurt))[-5:]
        if len(past) < 3:
            continue
        k = round(5 * sum(d in played for d in past) / len(past))
        f = table[k] / table[5]
        if f < 0.98:
            part[pid] = round(f, 3)
    return part


# Next-game play rate of a player with no designation, by stage of the season (2021-24 panel, top-100 players, non-b2b
# games after a game he played): Oct 1 - Nov 10 0.955 (n=2,120), mid-Nov - mid-Mar 0.944 (the whole-season figure,
# n=16,475), Mar 15 on 0.930 (n=2,540). Review 2 (F2 refinement): use the stage's rate until this season's own log
# has 300+ graded healthy games, then this season's rate.
STAGE_RATE = (("10-01", "11-10", 0.955), ("03-15", "06-30", 0.930))
OWN_MIN = 300


def next_game_healthy(today):
    """(rate, basis) for the first point of the healthy curve."""
    log = _load("availability_log.json", {"open": {}, "graded": []})
    # only predictions graded on the status at FIRST sight (review 3, finding 2): older records carry the last status
    # before the game, so their 'healthy' group is 'still undesignated at tip' (99.9%), not a next-game rate
    own = [r for r in log.get("graded", []) if r.get("first") and r.get("status") is None and r.get("b2b") is False]
    if len(own) >= OWN_MIN:
        return round(sum(bool(r["played"]) for r in own) / len(own), 3), f"this season's own rate, {len(own)} graded games"
    md = today[5:]
    rate = next((r for lo, hi, r in STAGE_RATE if lo <= md <= hi), M.get("_q0_hist", M["healthy_curve"]["q"][0]))
    return rate, f"historical rate for this stage of the season (own log: {len(own)} of {OWN_MIN} graded games)"


def gameday_healthy():
    """(rate, n) for a player with no designation at the last run before his game (any game, b2b included), or None
    until 300 are graded. Used only for games that tip today (site/engine.js playProb, daysAhead 0)."""
    log = _load("availability_log.json", {"open": {}, "graded": []})
    late = [r for r in log.get("graded", []) if (r.get("last_status") if r.get("first") else r.get("status")) is None]
    return (round(sum(bool(r["played"]) for r in late) / len(late), 3), len(late)) if len(late) >= OWN_MIN else None


DESIG_K = 50     # the published rate counts as 50 games against this season's own graded ones


def calibrate_designations():
    """Play rates by Sleeper designation, from this season's graded predictions blended with the published table
    (worth DESIG_K games). The published 48% is the NBA's official 'Questionable' at the first report; Sleeper's
    GTD/DTD labels are not the same thing: graded this season (Nov 10), GTD players played 78.5% (n=158), DTD 91%
    (n=35). Returns {designation: (rate, n)} and updates M for this run."""
    log = _load("availability_log.json", {"open": {}, "graded": []})
    groups = {"Questionable": ("GTD", "DTD", "Questionable", "Day-To-Day"), "Probable": ("Probable",), "Doubtful": ("Doubtful",)}
    M.setdefault("_designation_src", dict(M["designation"]))
    out = {}
    graded = log.get("graded", [])
    late_status = lambda r: r.get("last_status") if r.get("first") else r.get("status")   # older records: last status
    M["designation_gameday"] = {"Out": 0.0}
    for key, labels in groups.items():
        src = M["_designation_src"][key]
        # (a) still carrying the label at the last run before the game: for games that tip today
        late = [r for r in graded if late_status(r) in labels]
        gameday = (src * DESIG_K + sum(bool(r["played"]) for r in late)) / (DESIG_K + len(late))
        M["designation_gameday"][key] = round(gameday, 3)
        # (b) the label when the game became his next game: what a call made a day or more ahead needs. Until first-sight
        # games are graded, the prior is halfway between the published first-report rate and the game-day rate: the
        # Nov 10 log bounds Sleeper's GTD at first sight between 49% (every fresh 'Out' began as GTD) and 78%.
        rs = [r for r in graded if r.get("first") and r.get("status") in labels]
        prior = (src + gameday) / 2
        rate = (prior * DESIG_K + sum(bool(r["played"]) for r in rs)) / (DESIG_K + len(rs))
        M["designation"][key] = round(rate, 3)
        out[key] = (round(rate, 3), len(rs))
    M["designation_basis"] = {k: f"{v[0]} from {v[1]} graded games this season + the published rate as {DESIG_K}" for k, v in out.items()}
    return out


def set_next_game(rate, basis):
    """Replace the curve's first point (next game) for this run; the rest of the curve is unchanged."""
    M.setdefault("_q0_hist", M["healthy_curve"]["q"][0])
    M["healthy_curve"]["q"][0] = rate
    M["healthy_next_basis"] = basis


def log_and_grade(avail, book, is_final, today, healthy=None):
    """Log each player's next-game probability; grade logged games once final. Returns calibration by bucket."""
    log = _load("availability_log.json", {"open": {}, "graded": []})
    # The record made when a game becomes the player's next game is the prediction that gets graded (first: True).
    # Later runs only add last_status / last_q beside it (review 3, finding 2: rewriting the record on every run graded
    # everyone on their status at tip, so 'healthy' and 'GTD' kept only the players still carrying that label).
    for pid, h in (healthy or {}).items():
        d, qv = h[0], h[1]
        old = log["open"].get(f"{d}|{pid}")
        if old is None:
            log["open"][f"{d}|{pid}"] = {"q": qv, "status": None, "missed": 0, "timeline": False,
                                         "b2b": h[2] if len(h) > 2 else None, "first": True, "last_status": None, "last_q": qv}
        elif old.get("first"):
            old["last_status"], old["last_q"] = None, qv            # cleared since the first sight
    for pid, a in avail.items():
        nxt = min(a["q"]) if a["q"] else None
        if nxt:
            rec = {"q": a["q"][nxt], "status": a["status"], "missed": a["missed"], "timeline": bool(a["timeline"])}
            old = log["open"].get(f"{nxt}|{pid}")
            if old is None:
                log["open"][f"{nxt}|{pid}"] = dict(rec, first=True, last_status=a["status"], last_q=a["q"][nxt])
            elif old.get("first"):
                old["last_status"], old["last_q"] = a["status"], a["q"][nxt]
            else:
                log["open"][f"{nxt}|{pid}"] = rec                   # opened before this change: graded the old way
    for key in list(log["open"]):
        date, pid = key.split("|")
        team = book.team(pid)
        if not is_final(date, team):
            continue
        rec = log["open"].pop(key)
        rec.update(date=date, pid=pid, played=any(g[0] == date for g in book.done(pid)))
        log["graded"].append(rec)
    log["graded"] = log["graded"][-3000:]
    buckets = {}
    for r in log["graded"]:
        b = f"{int(min(r['q'], 0.999) * 5) * 20}-{int(min(r['q'], 0.999) * 5) * 20 + 20}%"
        x = buckets.setdefault(b, {"n": 0, "pred": 0.0, "played": 0})
        x["n"] += 1
        x["pred"] += r["q"]
        x["played"] += r["played"]
    log["calibration"] = {b: {"n": x["n"], "predicted": round(x["pred"] / x["n"], 3), "actual": round(x["played"] / x["n"], 3)}
                          for b, x in sorted(buckets.items())}
    os.makedirs(STATE, exist_ok=True)
    json.dump(log, open(os.path.join(STATE, "availability_log.json"), "w"))
    return log["calibration"]
