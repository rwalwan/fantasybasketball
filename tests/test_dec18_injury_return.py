"""Dec 18 (Ryan: "Why is it telling me to drop Jalen Duren, this is insane"). Live case: Duren (DET C, prior 49 FP/G)
missed 22 straight games listed Out (Oct 24 - Dec 14), came back Dec 16 on a minutes limit (17 min) and is still on
Ryan's IR. The IR card said "release him": his rest-of-season value was 30.9 per week, the lowest on the roster.

Why: the participation rule ("a healthy bench player who sat out recent team games plays less", run.py) only skips
players averaging 20+ minutes. Duren's 3 games this season were 28, 10 (hurt in that game) and 17 (minutes limit)
= 18.5 average, so he counted as a bench player, and he had played 1 of Detroit's last 5 games. That put every one of
his future games at 0.39x his play chance (0.366 / 0.929), all season.

Rule: a team game he missed while listed injured (any Sleeper status) is an injury absence, not a benching, so it
doesn't count in his last-5 window; the window reaches back to the last 5 team games he wasn't listed injured for.
The availability log's record for a game carries `missed` = the team games he had missed in a row before it, so one
record (the newest one is always kept) covers the whole streak even after older records are trimmed.
A healthy bench player who simply sits still gets the factor."""
import os, sys, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from app import availability as av

TABLE = [0.13, 0.366, 0.474, 0.607, 0.748, 0.929]
DET = [f"2026-10-{d:02d}" for d in (20, 23, 25, 27, 29, 31)] + [f"2026-11-{d:02d}" for d in range(2, 31, 2)] \
    + ["2026-12-02", "2026-12-05", "2026-12-10", "2026-12-13", "2026-12-14", "2026-12-16", "2026-12-18"]
team_dates = {"DET": {d: {} for d in DET}}
final = lambda d, t: d < "2026-12-18"
i16 = DET.index("2026-12-16")
assert i16 - 2 == 24, i16                            # the fixture has 24 team games between Oct 23 and Dec 16


class Book:
    def __init__(self, done): self._d = done
    def done(self, pid): return self._d.get(pid, [])


meta = {"2438": {"team": "DET", "injury_status": None},     # Duren: healthy again
        "B1": {"team": "DET", "injury_status": None},       # a real bench player: 12 min, sat 3 of the last 5
        "B2": {"team": "DET", "injury_status": None}}       # a bench player who sat while listed questionable
book = Book({"2438": [("2026-10-20", 45.0, 28.0), ("2026-10-23", 25.0, 10.1), ("2026-12-16", 32.5, 17.4)],
             "B1": [(d, 10.0, 12.0) for d in DET[:i16 - 4]] + [("2026-12-13", 8.0, 11.0), ("2026-12-16", 9.0, 12.0)],
             "B2": [(d, 10.0, 12.0) for d in DET[:i16 - 1]]})
# the availability log after trimming: only Duren's newest records survive (the Dec 16 one says 24 missed before it)
log = {"open": {"2026-12-18|2438": {"q": 0.953, "status": None, "missed": 0}},
       "graded": [{"date": "2026-12-13", "pid": "2438", "status": "Out", "missed": 21, "played": False},
                  {"date": "2026-12-14", "pid": "2438", "status": "Out", "missed": 22, "played": False},
                  {"date": "2026-12-16", "pid": "2438", "status": "Out", "missed": 24, "played": True},
                  {"date": "2026-12-14", "pid": "B2", "status": "Questionable", "missed": 0, "played": False},
                  {"date": "2026-12-16", "pid": "B2", "status": "Out", "missed": 1, "played": False},
                  {"date": "2026-12-13", "pid": "B1", "status": None, "missed": 0, "played": True},
                  {"date": "2026-12-14", "pid": "B1", "status": None, "missed": 0, "played": False}]}

inj = av.injury_absences(log, team_dates, meta)
assert set(DET[2:i16]) <= inj["2438"], sorted(set(DET[2:i16]) - inj["2438"])   # Oct 25 - Dec 14: all injury misses
assert "2026-12-16" not in inj["2438"] and "2026-10-23" not in inj["2438"]
assert "B1" not in inj                                # healthy records only: no injury absence
assert inj["B2"] == {"2026-12-14", "2026-12-16"}, inj["B2"]

part = av.participation(meta, book, team_dates, final, inj, TABLE)
assert "2438" not in part, f"Duren's injury absence counted as benchings: factor {part.get('2438')}"
assert part["B1"] == round(TABLE[2] / TABLE[5], 3), part      # played Dec 13 and 16 only: 2 of the last 5, healthy
assert "B2" not in part, part                                 # sat only while listed: still a full-participation player

# without the log (the old rule), Duren's 22 straight injury misses count as benchings: 1 of the last 5
old = av.participation(meta, book, team_dates, final, {}, TABLE)
assert old["2438"] == round(TABLE[1] / TABLE[5], 3), old
print("ok: dec18 injury return", {"duren_now": part.get("2438", 1.0), "duren_old_rule": old["2438"], "bench": part["B1"]})
