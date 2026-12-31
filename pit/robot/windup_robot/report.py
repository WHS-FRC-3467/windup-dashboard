"""Makes a match report from one robot log, as JSON.

    python -m windup_robot.report <log>

The charts and the motor table are measured here. What went wrong comes from logcheck, the team's log checker, in `robot/logcheck`.
Logs from 2026 (roboRIO) and 2027 (SystemCore) name some values differently; both are read.
"""

from __future__ import annotations

import json
import math
import statistics
import struct
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from .wpilog import Entry, Log, number, open_log, text

VERSION = 3
LOGCHECK = Path(__file__).parent.parent / "logcheck" / "logcheck.py"
LOGCHECK_SECONDS = 90
BUCKET = 0.5  # seconds in one point of the charts
BEFORE, AFTER = 10.0, 15.0  # seconds charted around the match
SHOWN = 60  # events kept of each kind

ENABLED = "DriverStation/Enabled"
VOLTS = "SystemStats/BatteryVoltage"
BROWNOUT = {"SystemStats/BrownedOut", "SystemStats/Faults/Brownout"}
FMS = "DriverStation/FMSAttached"
EPOCH = {"SystemStats/EpochTimeMicros", "SystemStats/EpochTime"}
CLOCK_SET = {"SystemStats/SystemTimeValid", "SystemStats/EpochTimeValid"}
# What the power distribution measured, or else robot code's own estimate, which read about twice as high in 2026.
MEASURED_AMPS = "PowerDistribution/TotalCurrent"
ESTIMATED_AMPS = "RealOutputs/PowerProfiler/CurrentAmps"
CHANNEL_AMPS = "PowerDistribution/ChannelCurrent"
# Which power hub channels feed each motor, by the robot code's project name. A mechanism with several motors has several.
CHANNELS: dict[str, dict[str, list[int]]] = json.loads((Path(__file__).parent / "power_channels.json").read_text("utf-8"))
SINGLE = {
    "DriverStation/EventName": "event",
    "DriverStation/MatchType": "matchType",
    "DriverStation/MatchNumber": "matchNumber",
    "DriverStation/ReplayNumber": "replay",
    "RealOutputs/Battery/BatteryName": "battery",
    "RealMetadata/ProjectName": "project",
}
LEVELS = {1: "practice", 2: "qual", 3: "playoff"}
# The last word of a motor's value, by what it measures. Drive motors in 2026 logs measured only stator current.
TEMPERATURE = ("Temperature",)
AMPS = ("SupplyCurrent", "CurrentAmps")


def _motor(name: str) -> tuple[str, str] | None:
    """Which motor a value belongs to, and what it is. None if it isn't a motor's."""
    if name.startswith(("SystemStats/", "RealOutputs/", "PowerDistribution/", "NetworkInputs/")):
        return None
    for kind, endings in (("temp", TEMPERATURE), ("amps", AMPS)):
        for ending in endings:
            if name.endswith(ending):
                return name.removesuffix(ending).rstrip("/"), kind
    return None


def _wanted(e: Entry) -> bool:
    n = e.name
    if e.type == "boolean":
        return n in (ENABLED, FMS) or n in BROWNOUT or n in CLOCK_SET
    if e.type in ("double", "float", "int64"):
        return (
            n in (VOLTS, "Timestamp", MEASURED_AMPS, ESTIMATED_AMPS) or n in EPOCH or n in SINGLE or _motor(n) is not None
        )  # fmt: skip
    if e.type == "double[]":
        return n == CHANNEL_AMPS
    return e.type == "string" and n in SINGLE


class Held:
    """A value that stays as it was until the next record, because AdvantageKit only logs changes."""

    def __init__(self):
        self.points: list[tuple[float, float]] = []

    def add(self, t: float, value: float) -> None:
        self.points.append((t, value))

    def spans(self, start: float, end: float):
        """(from, to, value) covering start to end."""
        for i, (t, value) in enumerate(self.points):
            until = self.points[i + 1][0] if i + 1 < len(self.points) else end
            a, b = max(t, start), min(until, end)
            if b > a:
                yield a, b, value

    def at(self, when: float) -> float | None:
        found = None
        for t, value in self.points:
            if t > when:
                break
            found = value
        return found


def _off_times(held: Held, start: float, end: float, bad: bool) -> list[list[float]]:
    """[[seconds from start, how long]] for each time a true/false value was `bad`."""
    out: list[list[float]] = []
    for a, b, value in held.spans(start, end):
        if bool(value) != bad:
            continue
        if out and abs(out[-1][0] + out[-1][1] - (a - start)) < 1e-6:
            out[-1][1] += b - a
        else:
            out.append([a - start, b - a])
    return [[round(t, 2), round(s, 2)] for t, s in out]


def _mean(held: Held, start: float, end: float) -> float | None:
    total = seconds = 0.0
    for a, b, value in held.spans(start, end):
        total += abs(value) * (b - a)
        seconds += b - a
    return total / seconds if seconds else None


def _busiest_second(held: Held, start: float, end: float) -> float | None:
    """The highest one-second average, so a single spike doesn't count as the motor working hard."""
    bins: dict[int, float] = defaultdict(float)
    for a, b, value in held.spans(start, end):
        while a < b:
            i = int(a - start)
            step = min(b, start + i + 1) - a
            if step <= 1e-9:  # rounding at the edge of a second
                step = 1e-6
            bins[i] += abs(value) * step
            a += step
    return max(bins.values()) if bins else None


def _chart(held: Held, start: float, end: float, zero: float, pick) -> list[list[float]]:
    bins: dict[int, float] = {}
    for a, b, value in held.spans(start, end):
        for i in range(int((a - start) / BUCKET), int((b - start - 1e-9) / BUCKET) + 1):
            bins[i] = value if i not in bins else pick(bins[i], value)
    return [[round(start - zero + i * BUCKET, 1), round(v, 2)] for i, v in sorted(bins.items())]


def _celsius(value: float, unit: str | None) -> float | None:
    """WPILib logs temperatures in kelvin. Exactly 0 °C means the motor never answered."""
    kelvin = unit == "kelvin" or value > 200
    c = value - 273.15 if kelvin else value
    return c if abs(c) > 0.01 and -40 < c < 200 else None


def _round(value: float | None, digits: int = 1) -> float | None:
    return None if value is None else round(value, digits)


def went_wrong(file: Path, start: float) -> dict:
    """logcheck's findings, with times counted from `start`. If it can't run, that is said, so it never looks like a pass."""
    try:
        done = subprocess.run([sys.executable, str(LOGCHECK), "check", "--json", str(file)], capture_output=True, encoding="utf-8", timeout=LOGCHECK_SECONDS)
        found = json.loads(done.stdout) if done.returncode == 0 else {"error": (done.stderr.strip().splitlines() or ["it stopped"])[-1]}
    except (OSError, ValueError, subprocess.TimeoutExpired) as e:
        found = {"error": f"logcheck didn't finish ({type(e).__name__})"}
    if "error" in found:
        return {"findings": [], "passed": [], "notChecked": [{"check": "Everything", "why": found["error"][:300]}]}
    findings = []
    for f in found["findings"]:
        # logcheck lists the worst times first, and not all of them.
        look = f["times"][0]["from"] if f["times"] else None
        findings.append({
            "level": {"FAIL": "bad", "WARN": "warn"}.get(f["level"], "info"),
            "title": f["title"][:300],
            "detail": f["detail"][:1000],
            "at": None if look is None else round(look - start, 1),
            "logAt": None if look is None else round(look, 1),
            "signals": f["signals"][:3],
        })  # fmt: skip
    return {"findings": findings, "passed": found["passed"], "notChecked": found["not_checked"]}


def make_report(log: Log, file: Path | None = None) -> dict:
    held: dict[str, Held] = defaultdict(Held)
    single: dict[str, list[tuple[float, object]]] = defaultdict(list)
    motors: dict[tuple[str, str], Held] = defaultdict(Held)
    units: dict[tuple[str, str], str | None] = {}
    inside: set[str] = set()  # motors that logged the current inside them, not what they took from the battery
    channels: list[tuple[float, tuple[float, ...]]] = []
    clock_from, epoch = None, None  # when the robot's clock was set, and (log time, real time) after that
    first = last = None

    for r in log.records(_wanted):
        name, t = r.entry.name, r.time
        first = t if first is None else first
        last = t if last is None else max(last, t)
        if name == "Timestamp":
            continue
        if r.entry.type == "boolean":
            value = bool(r.data[0]) if len(r.data) else False
            if name in CLOCK_SET:
                clock_from = t if value and clock_from is None else clock_from
            else:
                held[name].add(t, value)
        elif r.entry.type == "string":
            if words := text(r).strip():
                single[SINGLE[name]].append((t, words[:100]))
        elif r.entry.type == "double[]":
            channels.append((t, struct.unpack(f"<{len(r.data) // 8}d", r.data[: len(r.data) // 8 * 8])))
        else:
            value = number(r)
            if value is None:
                continue
            if name in EPOCH:
                if epoch is None and clock_from is not None and value > 1.6e15:
                    epoch = (t, value / 1e6)
            elif name in SINGLE:
                single[SINGLE[name]].append((t, int(value)))
            elif motor := _motor(name):
                units[motor] = r.entry.unit
                motors[motor].add(t, value)
                if name.endswith("CurrentAmps"):
                    inside.add(motor[0])
            else:
                held[name].add(t, value)

    begin, stop = first or 0.0, last or 0.0
    on = [(a, b) for a, b, v in held[ENABLED].spans(begin, stop) if v]
    # A log can hold several short enables in the pit. The match runs from the first to the last of them.
    start, end = (on[0][0], on[-1][1]) if on else (begin, stop)

    def known(name: str, default=None):
        """As it was when the match began. Afterwards the field can already be on the next match."""
        values = single.get(name, [])
        return next((v for t, v in reversed(values) if t <= start + 1), values[0][1] if values else default)

    match = None
    level = LEVELS.get(known("matchType", 0))
    if on and level and held[FMS].at(start + 1):
        match = {
            "event": str(known("event", "")).lower(),
            "level": level,
            "number": known("matchNumber", 0),
            "replay": known("replay", 0),
        }

    volts = held[VOLTS]
    before = [v for _, _, v in volts.spans(max(begin, start - 5), start)] if on else [v for _, v in volts.points]
    during = [(v, a) for a, _, v in volts.spans(start, end)] if on else []
    low = min(during, default=None)
    after = [v for a, b, v in volts.spans(end + 5, end + 15)] if on else []
    browned = Held()
    for name in BROWNOUT:
        browned.points += held[name].points
    browned.points.sort()

    fed_by = CHANNELS.get(str(known("project", "")), {}) if channels else {}
    found_motors = []
    for name in sorted({m for m, _ in motors}):
        temp, amps = motors.get((name, "temp")), motors.get((name, "amps"))
        fed = fed_by.get(name, [])
        if fed:
            amps = Held()
            for t, all_amps in channels:
                total = sum(all_amps[i] for i in fed if i < len(all_amps))
                if math.isfinite(total):
                    amps.add(t, total)
        c = [x for _, v in temp.points if (x := _celsius(v, units[name, "temp"])) is not None] if temp else []
        found_motors.append({
            "name": name,
            "startC": _round(c[0] if c else None),
            "maxC": _round(max(c, default=None)),
            "avgAmps": _round(_mean(amps, start, end) if amps and on else None),
            "maxAmps": _round(_busiest_second(amps, start, end) if amps and on else None),
            "source": "hub" if fed else "motor" if name in inside else "battery",
            "count": len(fed) or 1,
        })  # fmt: skip

    chart = (max(begin, start - BEFORE), min(stop, end + AFTER)) if on else (begin, begin)
    measured = bool(held[MEASURED_AMPS].points)
    amps_total = held[MEASURED_AMPS if measured else ESTIMATED_AMPS]
    zero = lambda t: round(t - start, 1)  # noqa: E731
    return {
        "v": VERSION,
        "match": match,
        # When the match began if the robot's clock was set, else null.
        "startedAt": round((epoch[1] + start - epoch[0]) * 1000) if epoch else None,
        "logSeconds": round(stop - begin, 1),
        "enabledSeconds": round(sum(b - a for a, b in on), 1),
        "whole": log.whole,
        "battery": {
            "name": known("battery"),
            "resting": _round(statistics.median(before) if before else None, 2),
            "min": _round(low[0] if low else None, 3),
            "minAt": zero(low[1]) if low else None,
            "after": _round(statistics.median(after) if after else None, 2),
            "avgAmps": _round(_mean(amps_total, start, end) if on else None),
            "maxAmps": _round(_busiest_second(amps_total, start, end) if on else None),
        },
        "ampsMeasured": measured,
        "brownouts": _off_times(browned, start, end, bad=True) if on else [],
        "enabled": [[zero(a), round(b - a, 1)] for a, b in on][:SHOWN],
        "voltsChart": _chart(volts, *chart, start, min),
        "motors": found_motors[:SHOWN],
        "check": went_wrong(file, start) if file and on else {"findings": [], "passed": [], "notChecked": []},
    }  # fmt: skip


def main() -> None:
    try:
        file = Path(sys.argv[1])
        print(json.dumps(make_report(open_log(file), file), separators=(",", ":"), allow_nan=False))
    except (IndexError, OSError, ValueError) as e:
        print(e or "Give the log's path", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
