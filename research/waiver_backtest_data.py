"""Season files for tools/waiver_backtest.mjs (Nov 29): every game of 2021-25 scored the "we back" way.

  2021-23: research/data/games.parquet (NBA box scores; team per game, so team schedules are real)
  2024-25: the learning branch's seasons/<year>.json.gz (Sleeper's per-game stats; no team field)

Writes <out>/season_<year>.json = {season, players: {pid: [[date, fp, min], ...]}, pteam: {pid: [[date, team]]} | null,
teamDates: {team: [dates]} | null}. Needs pandas + pyarrow and `git fetch origin learning`.
Usage: python3 research/waiver_backtest_data.py <out_dir>
"""
import gzip
import json
import os
import subprocess
import sys

import pandas as pd

out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/waiver_bt"
os.makedirs(out, exist_ok=True)
g = pd.read_parquet(os.path.join(os.path.dirname(__file__), "data", "games.parquet"),
                    columns=["season_year", "pid", "team", "date", "fp", "min", "played"])
for sy, d in g.groupby("season_year"):
    y = str(sy)[:4]
    team_dates = {t: sorted(set(str(x)[:10] for x in dd.date)) for t, dd in d.groupby("team")}
    dp = d[d.played].sort_values("date")
    players = {f"nba:{pid}": [[str(a)[:10], float(f), float(m)] for a, f, m in zip(dd.date, dd.fp, dd["min"])] for pid, dd in dp.groupby("pid")}
    pteam = {f"nba:{pid}": [[str(a)[:10], t] for a, t in zip(dd.date, dd.team)] for pid, dd in dp.groupby("pid")}
    json.dump({"season": y, "players": players, "pteam": pteam, "teamDates": team_dates}, open(os.path.join(out, f"season_{y}.json"), "w"))
    print(y, len(players), sum(len(v) for v in players.values()))
for y in ["2024", "2025"]:
    raw = subprocess.run(["git", "show", f"origin/learning:seasons/{y}.json.gz"], capture_output=True, check=True).stdout
    d = json.loads(gzip.decompress(raw))
    players = {p: [[a, float(f), float(m)] for a, f, m in v if m and m > 0] for p, v in d.items() if not p.startswith("TEAM_")}
    json.dump({"season": y, "players": players, "pteam": None, "teamDates": None}, open(os.path.join(out, f"season_{y}.json"), "w"))
    print(y, len(players), sum(len(v) for v in players.values()))
