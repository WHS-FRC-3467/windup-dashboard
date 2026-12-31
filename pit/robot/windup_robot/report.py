"""Makes a match report from one robot log, as JSON.

    python -m windup_robot.report <log>

It only measures. What counts as a problem is decided in shared/logReport.ts, which also has the shape of the result.
Logs from 2026 (roboRIO) and 2027 (SystemCore) name some values differently; both are read.
"""

from __future__ import annotations

import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path

from .wpilog import Entry, Log, number, open_log, text, texts

VERSION = 1
BUCKET = 0.5  # seconds in one point of the charts
BEFORE, AFTER = 10.0, 15.0  # seconds charted around the match
SHOWN = 60  # events kept of each kind

ENABLED = "DriverStation/Enabled"
VOLTS = "SystemStats/BatteryVoltage"
BROWNOUT = {"SystemStats/BrownedOut", "SystemStats/Faults/Brownout"}
FMS = "DriverStation/FMSAttached"
DS = "DriverStation/DSAttached"
RADIO = "RadioStatus/Connected"
LOOP = {"RealOutputs/LoggedRobot/FullCycleMS", "RealOutputs/LoggedRobot/UserCodeMS"}
EPOCH = {"SystemStats/EpochTimeMicros", "SystemStats/EpochTime"}
CLOCK_SET = {"SystemStats/SystemTimeValid", "SystemStats/EpochTimeValid"}
# What the power distribution measured, or else robot code's own estimate, which read about twice as high in 2026.
MEASURED_AMPS = "PowerDistribution/TotalCurrent"
ESTIMATED_AMPS = "RealOutputs/PowerProfiler/CurrentAmps"
ENERGY = "RealOutputs/PowerProfiler/EnergyWattHours/"
METADATA = "RealMetadata/"
SINGLE = {
    "DriverStation/EventName": "event",
    "DriverStation/MatchType": "matchType",
    "DriverStation/MatchNumber": "matchNumber",
    "DriverStation/ReplayNumber": "replay",
    "RealOutputs/Battery/BatteryName": "battery",
}
LEVELS = {1: "practice", 2: "qual", 3: "playoff"}
NOT_DEVICES = ("SystemStats/", "RealOutputs/", "RealMetadata/", "DriverStation/", "NetworkInputs/", "RadioStatus/")
# The last word of a motor's value, by what it measures. Drive motors in 2026 logs measured only stator current.
TEMPERATURE = ("Temperature",)
AMPS = ("SupplyCurrent", "CurrentAmps")
CAN = {
    "SystemStats/CANBus/Utilization": ("CAN", "load"),
    "SystemStats/CANBus/ReceiveErrorCount": ("CAN", "rx"),
    "SystemStats/CANBus/TransmitErrorCount": ("CAN", "tx"),
    "SystemStats/CANBus/OffCount": ("CAN", "off"),
}
for _bus in range(5):
    _name = f"SystemStats/Network/CAN{_bus}"
    CAN[f"{_name}/Utilization"] = (f"can_s{_bus}", "load")
    CAN[f"{_name}/RX/Errors"] = (f"can_s{_bus}", "rx")
    CAN[f"{_name}/TX/Errors"] = (f"can_s{_bus}", "tx")


def _is_device(name: str) -> bool:
    return name.endswith("Connected") and not name.startswith(NOT_DEVICES)


def device_of(name: str) -> str:
    """"Flywheel/Connected" is Flywheel, and 2026's "Drive/Module2/TurnEncoderConnected" is Drive/Module2/TurnEncoder."""
    return name.removesuffix("Connected").rstrip("/")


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
        return n in (ENABLED, FMS, DS, RADIO) or n in BROWNOUT or n in CLOCK_SET or _is_device(n)
    if e.type in ("double", "float", "int64"):
        return (
            n in (VOLTS, "Timestamp") or n in LOOP or n in EPOCH or n in (MEASURED_AMPS, ESTIMATED_AMPS) or n in CAN or n in SINGLE
            or n.startswith(ENERGY) or _motor(n) is not None
        )  # fmt: skip
    if e.type == "string":
        return n in SINGLE or n.startswith(METADATA)
    return e.type == "string[]" and n.startswith("RealOutputs/") and n.endswith(("Alerts/errors", "Alerts/warnings"))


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


def make_report(log: Log) -> dict:
    held: dict[str, Held] = defaultdict(Held)
    single: dict[str, list[tuple[float, object]]] = defaultdict(list)
    code: dict[str, str] = {}
    energy: dict[str, float] = {}
    alerts: dict[tuple[str, str], Held] = defaultdict(Held)
    shown: dict[str, set[str]] = defaultdict(set)
    motors: dict[tuple[str, str], Held] = defaultdict(Held)
    units: dict[tuple[str, str], str | None] = {}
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
            if name.startswith(METADATA):
                code[name.removeprefix(METADATA)] = text(r)[:200]
            elif words := text(r).strip():
                single[SINGLE[name]].append((t, words[:100]))
        elif r.entry.type == "string[]":
            level = "error" if name.endswith("errors") else "warning"
            now = {w[:300] for w in texts(r) if w.strip()}
            for words in now ^ shown[name]:
                alerts[level, words].add(t, words in now)
            shown[name] = now
        else:
            value = number(r)
            if value is None:
                continue
            if name in EPOCH:
                if epoch is None and clock_from is not None and value > 1.6e15:
                    epoch = (t, value / 1e6)
            elif name in SINGLE:
                single[SINGLE[name]].append((t, int(value)))
            elif name.startswith(ENERGY):
                energy[name.removeprefix(ENERGY)] = value
            elif motor := _motor(name):
                units[motor] = r.entry.unit
                motors[motor].add(t, value)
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

    def drops(names) -> list[dict]:
        found = []
        for name in names:
            times = _off_times(held[name], start, end, bad=False)
            if times:
                found.append({"name": device_of(name), "times": times[:SHOWN], "count": len(times), "seconds": round(sum(s for _, s in times), 1)})  # fmt: skip
        return sorted(found, key=lambda d: -d["seconds"])

    found_motors = []
    for name in sorted({m for m, _ in motors}):
        temp, amps = motors.get((name, "temp")), motors.get((name, "amps"))
        c = [x for _, v in temp.points if (x := _celsius(v, units[name, "temp"])) is not None] if temp else []
        found_motors.append({
            "name": name,
            "startC": _round(c[0] if c else None),
            "maxC": _round(max(c, default=None)),
            "avgAmps": _round(_mean(amps, start, end) if amps and on else None),
            "maxAmps": _round(_busiest_second(amps, start, end) if amps and on else None),
        })  # fmt: skip

    buses: dict[str, dict] = {}
    for name, (bus, kind) in CAN.items():
        if not held[name].points:
            continue
        b = buses.setdefault(bus, {"name": bus, "avgLoad": None, "maxLoad": None, "newErrors": 0, "offs": 0})
        values = [v for _, _, v in held[name].spans(start, end)]
        if kind == "load" and values:
            # 2026 logged a share, 2027 a percentage.
            scale = 100 if bus == "CAN" else 1
            b["maxLoad"], b["avgLoad"] = _round(max(values) * scale), _round((_mean(held[name], start, end) or 0) * scale)
        elif values:
            b["offs" if kind == "off" else "newErrors"] += int(max(values) - values[0])
    # Ports with nothing on them have no traffic.
    used = [b for b in buses.values() if b["maxLoad"] or b["newErrors"] or b["offs"]]

    loops = [v for n in LOOP for a, _, v in held[n].spans(start, end)] if on else []
    cycle = [v for a, _, v in held["RealOutputs/LoggedRobot/FullCycleMS"].spans(start, end)] if on else []
    raised = []
    for (level, words), when in sorted(alerts.items()):
        if times := _off_times(when, start, end, bad=True):
            raised.append({"level": level, "text": words, "at": times[0][0], "count": len(times)})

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
        "bootSeconds": round(start - begin, 1) if on else None,
        "enabledSeconds": round(sum(b - a for a, b in on), 1),
        "endsEnabled": bool(on) and stop - end < 0.5,
        "whole": log.whole,
        "code": {k: code.get(n) for k, n in (("project", "ProjectName"), ("branch", "GitBranch"), ("sha", "GitSHA"), ("built", "BuildDate"), ("dirty", "GitDirty"))},  # fmt: skip
        "battery": {
            "name": known("battery"),
            "resting": _round(statistics.median(before) if before else None, 2),
            "min": _round(low[0] if low else None, 2),
            "minAt": zero(low[1]) if low else None,
            "after": _round(statistics.median(after) if after else None, 2),
            "avgAmps": _round(_mean(amps_total, start, end) if on else None),
            "maxAmps": _round(_busiest_second(amps_total, start, end) if on else None),
        },
        "ampsMeasured": measured,
        "brownouts": _off_times(browned, start, end, bad=True) if on else [],
        "enabled": [[zero(a), round(b - a, 1)] for a, b in on][:SHOWN],
        "voltsChart": _chart(volts, *chart, start, min),
        "energy": [[k, round(v, 2)] for k, v in sorted(energy.items(), key=lambda e: -e[1]) if v > 0][:30],
        "devices": drops([n for n in held if _is_device(n)]) if on else [],
        "links": {
            "radio": _off_times(held[RADIO], start, end, bad=False)[:SHOWN] if on else [],
            "driverStation": _off_times(held[DS], start, end, bad=False)[:SHOWN] if on else [],
        },
        "motors": found_motors[:SHOWN],
        "buses": used,
        "loops": {
            "avgMs": _round(statistics.fmean(cycle) if cycle else None),
            "maxMs": _round(max(cycle, default=None)),
            "slow": sum(1 for v in cycle if v > 40),
        } if loops else None,
        "alerts": raised[:SHOWN],
    }  # fmt: skip


def main() -> None:
    try:
        print(json.dumps(make_report(open_log(Path(sys.argv[1]))), separators=(",", ":"), allow_nan=False))
    except (IndexError, OSError, ValueError) as e:
        print(e or "Give the log's path", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
