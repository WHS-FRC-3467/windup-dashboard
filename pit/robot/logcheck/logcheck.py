#!/usr/bin/env python3
"""Finds common problems in FRC robot logs (.wpilog, .wpilog.gz, .wpilogxz), and lets people or Claude look closer.

    python logcheck.py check match.wpilog          What went wrong in this match
    python logcheck.py trend logs/                 One line per match, to see what changes
    python logcheck.py signals match.wpilog Hood   Which signals are in the log
    python logcheck.py show match.wpilog 150 155 /SystemStats/BatteryVoltage ...    Their values between two times
    python logcheck.py console match.wpilog 150 155    What the code printed
"""
import argparse
import csv
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

import basic
import localization
from match import FAIL, INFO, WARN, CannotCheck, Finding, Match, total
from wpilog import Log, LogError

SECRET = ("hashedWpaKey", "wpaKeySalt")  # In the radio's status


def check(path):
    """Everything there is to say about one log, as plain data."""
    log = Log(path)
    m = Match(log)
    loc = localization.Localization(m)
    found, fine, cannot, numbers = [], [], [], {}
    for f in basic.CHECKS + localization.CHECKS:
        title = f.__doc__.splitlines()[0]
        try:
            result = f(m) if f in basic.CHECKS else f(m, loc)
        except CannotCheck as e:
            cannot.append((title, str(e)))
            continue
        except Exception as e:  # One broken check must not hide the others
            cannot.append((title, f"this check has a bug: {type(e).__name__}: {e}"))
            continue
        for x in result:
            for k, v in x.data.items():
                numbers[k] = v
        found += result
        if not any(x.level != INFO for x in result):
            fine.append(title)
    order = {FAIL: 0, WARN: 1, INFO: 2}
    found.sort(key=lambda x: order[x.level])
    t = lambda spans: [[round(a, 2), round(b, 2)] for a, b in spans]
    return {
        "file": Path(path).name, "path": str(path), "event": m.event, "match": m.name,
        "code": {"branch": m.latest("/RealMetadata/GitBranch"), "commit": str(m.latest("/RealMetadata/GitSHA", "?"))[:7]},
        "log_seconds": [round(log.start, 1), round(log.end, 1)], "auto": t(m.auto), "teleop": t(m.teleop),
        "connected_programs": sorted({n.split("/")[3].rsplit("@", 1)[0] for n in log.names(r"^/SystemStats/NTClients/.*/Connected$") if np.any(log.get(n)[1])}),
        "ending": log.problems,
        "findings": [{"level": x.level, "check": x.check, "title": x.title, "detail": x.detail,
                      "times": [{"from": round(a, 2), "to": round(b, 2), "when": m.when(a)} for a, b in x.times[:20]], "more_times": max(len(x.times) - 20, 0),
                      "signals": [s for s in x.signals if s]} for x in found],
        "passed": fine, "not_checked": [{"check": a, "why": b} for a, b in cannot],
        "numbers": _plain(numbers),
    }


def _plain(x):
    if isinstance(x, dict):
        return {str(k): _plain(v) for k, v in x.items()}
    if isinstance(x, (float, np.floating)):
        return round(float(x), 3) if np.isfinite(x) else None
    return int(x) if isinstance(x, np.integer) else x


def text(r):
    span = lambda s: f"{s[0]:.1f}-{s[1]:.1f}"
    lines = [f"# {r['event']} {r['match']}  ({r['file']})",
             f"Code {r['code']['branch']} {r['code']['commit']}. Auto " + (", ".join(map(span, r["auto"])) or "none")
             + ", teleop " + (", ".join(map(span, r["teleop"])) or "none") + ". Times in brackets are log seconds, as in AdvantageScope."
             + (f" Programs connected to the robot: {', '.join(r['connected_programs'])}." if r["connected_programs"] else "")]
    for level, head in ((FAIL, "Fix these"), (WARN, "Look at these"), (INFO, "Good to know")):
        some = [f for f in r["findings"] if f["level"] == level]
        if some:
            lines += ["", f"## {head}"]
        for f in some:
            lines.append(f"- **{f['title']}**" + (f" {f['detail']}" if f["detail"] else ""))
            if f["times"] and level != INFO:
                few = f["times"][:4]
                more = len(f["times"]) + f["more_times"] - len(few)
                lines.append("  At " + "; ".join(f"{x['when']} [{x['from']:.1f}" + (f"-{x['to']:.1f}" if x["to"] - x["from"] >= 0.1 else "") + "]" for x in few)
                             + (f"; and {more} more" if more else ""))
            if f["signals"] and level != INFO:
                lines.append("  Signals: " + ", ".join(f["signals"][:3]))
    lines += ["", "## Checked, and within limits", ", ".join(r["passed"]) or "-"]
    lines += ["", "## NOT checked, so could still be wrong"] + ([f"- {x['check']}: {x['why']}" for x in r["not_checked"]] or ["None. All checks ran."])
    if r["ending"]:
        lines += ["", f"The file ends with: {'; '.join(r['ending'])}. That is normal when the robot was turned off with its switch."]
    return "\n".join(lines)


COLUMNS = ["brownouts", "brownout_seconds", "auto_brownouts", "lowest_volts", "rest_volts", "battery_milliohms", "peak_amps", "late_loops", "loop_ms_p95",
           "disconnected_seconds", "freezes", "hottest_celsius", "odometry_rejected", "blocked_wheel_seconds", "stuck_seconds", "wheel_over_camera", "delay_ms", "delay_left_ms",
           "tags_seen_lowest", "bad_heights", "estimate_median_cm", "estimate_p90_cm", "auto_paused_seconds", "max_tilt_deg"]


def _safe(path):
    try:
        return check(path)
    except (LogError, OSError) as e:
        return {"file": Path(path).name, "path": str(path), "error": str(e)}


def files(paths):
    out = []
    for p in map(Path, paths):
        out += sorted(x for x in p.rglob("*") if x.name.endswith((".wpilog", ".wpilog.gz", ".wpilogxz"))) if p.is_dir() else [p]
    return out


def check_all(paths):
    paths = files(paths)
    if not paths:
        sys.exit("No .wpilog files there.")
    if len(paths) == 1:
        return [_safe(paths[0])]
    with ProcessPoolExecutor(4) as pool:  # Each log needs up to 1 GB of memory
        return list(pool.map(_safe, paths))


def cmd_check(a):
    results = check_all(a.logs)
    if a.json:
        print(json.dumps(results if len(results) > 1 else results[0], indent=1))
        return
    print("\n\n".join(text(r) if "error" not in r else f"# {r['file']}\nCan't read this log: {r['error']}" for r in results))


def cmd_trend(a):
    rows = []
    for r in check_all(a.logs):
        if "error" in r or not (r["auto"] or r["teleop"]):
            print(f"Left out {r['file']}: {r.get('error', 'the robot was never enabled')}", file=sys.stderr)
            continue
        fails = sorted({f["check"] for f in r["findings"] if f["level"] == FAIL})
        rows.append({"event": r["event"], "match": r["match"], "file": r["file"], "commit": r["code"]["commit"], "programs": " ".join(r["connected_programs"]), "fails": " ".join(fails),
                     **{c: r["numbers"].get(c) for c in COLUMNS}})
    rows.sort(key=lambda r: r["file"])
    out = open(a.csv, "w", newline="", encoding="utf-8") if a.csv else sys.stdout
    w = csv.DictWriter(out, list(rows[0]) if rows else ["event"], lineterminator="\n")
    w.writeheader()
    w.writerows({k: "" if v is None else v for k, v in r.items()} for r in rows)
    if a.csv:
        out.close()
        print(f"Wrote {len(rows)} matches to {a.csv}")


def find(log, name):
    """Signals with this name, or else that match it as a pattern."""
    if name in log:
        return [name]
    if "/" + name in log:
        return ["/" + name]
    if ":/" in name:  # Git Bash on Windows turns /Drive/x into C:/Program Files/Git/Drive/x
        parts = name.replace("\\", "/").split("/")
        for i in range(1, len(parts)):
            if "/" + "/".join(parts[i:]) in log:
                return ["/" + "/".join(parts[i:])]
    return log.names(name)


def cmd_signals(a):
    log = Log(a.log)
    names = find(log, a.pattern)
    for n in names[:a.limit]:
        t = log.times(n)
        print(f"{n}  [{log.types[n]}, {len(t)} changes, {t[0]:.1f}-{t[-1]:.1f}]")
    print(f"{len(names)} signals" + (f", {len(names) - a.limit} not shown. Add a pattern, or --limit" if len(names) > a.limit else ""))


def _word(x):
    if isinstance(x, (float, np.floating)):
        return f"{x:.4g}"
    if isinstance(x, (bool, np.bool_)):
        return "true" if x else "false"
    if isinstance(x, np.ndarray):
        return "[" + " ".join(_word(y) for y in x[:12]) + (" ..." if len(x) > 12 else "") + "]"
    s = " ".join(str(x).split())
    if any(k in s for k in SECRET):
        try:
            s = json.dumps(_hide(json.loads(s)))
        except ValueError:
            return "(hidden, has a radio key)"
    return s if len(s) <= 300 else s[:300] + "..."


def _hide(x):
    if isinstance(x, dict):
        return {k: _hide(v) for k, v in x.items() if k not in SECRET}
    return x


def cmd_show(a):
    log = Log(a.log)
    m = Match(log)
    names = []
    for n in a.signals:
        found = find(log, n)
        if not found:
            sys.exit(f"No signal matches {n}. Find them with: signals LOG PATTERN")
        names += [x for x in found if x not in names]
    if len(names) > 12:
        sys.exit(f"That matches {len(names)} signals. Choose at most 12:\n" + "\n".join(names[:40]))
    step = a.every or max((a.end - a.start) / 40, 0.02)
    grid = np.arange(a.start, a.end + step / 2, step)
    if len(grid) > 500:
        sys.exit("That would be over 500 rows. Use a larger --every, or a shorter time.")
    print(f"From {m.when(a.start)}. Each row has the last value before that time" + (", and [lowest highest] since the row before" if a.range else "") + ".")
    print("\t".join(["time"] + names))
    for g in grid:
        row = [f"{g:.2f}"]
        for n in names:
            t, v = log.get(n)
            i = np.searchsorted(t, g + 1e-7, "right") - 1
            word = _word(v[i]) if i >= 0 else "-"
            if a.range and i >= 0 and isinstance(v, np.ndarray) and v.ndim == 1 and v.dtype.kind in "fi":
                j = max(np.searchsorted(t, g - step + 1e-7, "right") - 1, 0)
                word += f" [{_word(float(v[j:i + 1].min()))} {_word(float(v[j:i + 1].max()))}]"
            row.append(word)
        print("\t".join(row))


def cmd_console(a):
    log = Log(a.log)
    if "/RealOutputs/Console" not in log:
        sys.exit("This log has no console output.")
    left = a.limit
    for t, v in zip(*log.get("/RealOutputs/Console")):
        for line in v.splitlines() if a.start <= t <= a.end else []:
            if line.strip() and (a.all or not basic._NORMAL.search(line.strip())):
                if not left:
                    print("... more. Use --limit, or a shorter time")
                    return
                left -= 1
                print(f"{t:.2f}  {line.rstrip()[:300]}")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(required=True)
    c = sub.add_parser("check", help="what went wrong")
    c.add_argument("logs", nargs="+", help="logs, or folders with logs")
    c.add_argument("--json", action="store_true", help="everything, for programs")
    c.set_defaults(run=cmd_check)
    c = sub.add_parser("trend", help="one line per match")
    c.add_argument("logs", nargs="+")
    c.add_argument("--csv", help="write a spreadsheet instead of printing")
    c.set_defaults(run=cmd_trend)
    c = sub.add_parser("signals", help="which signals are in a log")
    c.add_argument("log")
    c.add_argument("pattern", nargs="?", default="", help="regular expression")
    c.add_argument("--limit", type=int, default=80)
    c.set_defaults(run=cmd_signals)
    c = sub.add_parser("show", help="values of signals between two times")
    c.add_argument("log")
    c.add_argument("start", type=float, help="log seconds")
    c.add_argument("end", type=float)
    c.add_argument("signals", nargs="+", help="names or patterns")
    c.add_argument("--every", type=float, help="seconds between rows")
    c.add_argument("--range", action="store_true", help="also lowest and highest between rows")
    c.set_defaults(run=cmd_show)
    c = sub.add_parser("console", help="what the code printed")
    c.add_argument("log")
    c.add_argument("start", type=float, nargs="?", default=0)
    c.add_argument("end", type=float, nargs="?", default=1e9)
    c.add_argument("--all", action="store_true", help="also loop overruns and other normal messages")
    c.add_argument("--limit", type=int, default=60)
    c.set_defaults(run=cmd_console)
    a = p.parse_args()
    try:
        a.run(a)
    except (LogError, OSError) as e:
        sys.exit(f"Can't read this log: {e}")


if __name__ == "__main__":
    main()
