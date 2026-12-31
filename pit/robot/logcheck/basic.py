"""Checks for things that break: power, wiring, communication, motors and code."""
import re
from collections import Counter

import numpy as np

from match import FAIL, INFO, WARN, CannotCheck, Finding, runs, total

BATTERY = "/SystemStats/BatteryVoltage"


def log_file(m):
    """The log itself"""
    out = []
    if m.enabled and m.log.end - m.enabled[-1][1] < 0.5:
        out.append(Finding(FAIL, "log_file", "The log ends while the robot was enabled",
                           "The robot lost power, the code crashed, or the USB stick came loose.", [(m.log.end - 5, m.log.end)]))
    dirty = m.latest("/RealMetadata/GitDirty", "")
    if "ncom" in str(dirty):  # AdvantageKit's template spells it "Uncomitted"
        out.append(Finding(INFO, "log_file", "The code had changes that weren't committed",
                           "So the commit in this log isn't exactly what ran."))
    return out


def brownouts(m):
    """Brownouts"""
    m.need(BATTERY, "/SystemStats/BrownedOut")
    m.need_driving()
    spans = m.overlap(m.log.spans("/SystemStats/BrownedOut"))
    t, v = m.log.get(BATTERY)
    low = float(v[m.during(t)].min())
    if not spans:
        if low < 7.5:
            return [Finding(INFO, "brownouts", f"No brownout, but the battery dropped to {low:.1f} V", data={"brownouts": 0, "lowest_volts": low})]
        return []
    in_auto = m.overlap(spans, m.auto)
    draw = _draw(m, np.array([a for a, _ in spans]))
    detail = (f"{total(spans):.1f} s in all, {len(in_auto)} of them in auto. Lowest {low:.1f} V. Motors are turned off "
              "while this lasts.")
    if draw:
        detail += " Drawing the most at the peak just before (middle, estimated): " + ", ".join(f"{k} {a:.0f} A" for k, a in draw[:4]) + "."
    longest = sorted(spans, key=lambda s: s[0] - s[1])
    level = FAIL if total(spans) >= 1.0 or len(in_auto) >= 3 else WARN
    return [Finding(level, "brownouts", f"{len(spans)} brownout{'s' * (len(spans) > 1)}", detail, longest,
                    [BATTERY, "/PowerDistribution/TotalCurrent"],
                    {"brownouts": len(spans), "brownout_seconds": total(spans), "auto_brownouts": len(in_auto), "lowest_volts": low})]


def _draw(m, when):
    """[(what, amps)] from the battery at these times. Works out a motor's battery current from its stator current if needed."""
    log = m.log
    steps = np.arange(0, 0.11, 0.02)
    when = (when[:, None] - steps).ravel()
    volts = np.maximum(log.sample(BATTERY, when, 12.0), 5.0)
    out = {}
    for name in log.names(r"^/[^/]+/SupplyCurrent$"):
        out[name.split("/")[1]] = log.sample(name, when, 0.0)
    for name in log.names(r"^/[^/]+/SupplyCurrentAmps$"):
        t, v = log.get(name)
        i = np.maximum(np.searchsorted(t, when, "right") - 1, 0)
        out[name.split("/")[1]] = np.array([np.sum(v[k]) for k in i])
    for part in ("Drive", "Turn"):
        amps = 0.0
        for name in log.names(rf"^/Drive/Module\d/{part}CurrentAmps$"):
            stator = log.sample(name, when, 0.0)
            amps = amps + np.abs(stator * log.sample(name.replace("CurrentAmps", "AppliedVolts"), when, 0.0)) / volts
        if np.any(amps):
            out[f"swerve {'drive' if part == 'Drive' else 'steer'}"] = amps
    if not out:
        return []
    each = {k: a.reshape(-1, len(steps)) for k, a in out.items()}
    peak = sum(each.values()).argmax(1)
    out = {k: a[np.arange(len(a)), peak] for k, a in each.items()}
    return sorted(((k, float(np.median(a))) for k, a in out.items() if np.median(a) >= 5), key=lambda x: -x[1])


def battery(m):
    """Battery"""
    m.need(BATTERY)
    m.need_driving()
    t, v = m.log.get(BATTERY)
    start = m.driving[0][0]
    rest = v[(t > start - 15) & (t < start - 0.1)]
    if not len(rest):
        raise CannotCheck("no voltage before the match")
    rest = float(np.median(rest))
    data = {"rest_volts": rest}
    text = f"{rest:.2f} V before the match"
    amps = "/PowerDistribution/TotalCurrent"
    if m.log.count(amps) > 100:
        grid = m.grid(0.02)
        a, volts = m.log.sample(amps, grid, 0.0), m.log.sample(BATTERY, grid)
        # The middle voltage at each current, because the two aren't measured at the same moment
        bins = [(np.median(a[k]), np.median(volts[k]), k.sum()) for lo in range(0, 400, 20)
                if (k := (a >= lo) & (a < lo + 20)).sum() >= 25]
        if len(bins) >= 5:
            x, y, n = np.array(bins).T
            slope, open_volts = np.polyfit(x, y, 1, w=np.sqrt(n))
            data |= {"battery_milliohms": -slope * 1000, "peak_amps": float(a.max())}
            text += f", then lost {-slope * 100:.1f} V per 100 A. It gave up to {a.max():.0f} A"
    if rest < 12.2:
        return [Finding(WARN, "battery", f"The battery was low at the start: {rest:.2f} V", text + ".", [(start - 15, start)], [BATTERY], data)]
    return [Finding(INFO, "battery", "Battery", text + ".", data=data)]


def devices(m):
    """Motors, encoders, gyro and cameras staying connected"""
    names = [n for n in m.log.names(r"Connected$") if not re.search(r"NTClients|RadioStatus", n)]
    if not names:
        raise CannotCheck("no signals that end in Connected")
    never, drops = [], []
    for name in names:
        t, v = m.log.get(name)
        first = np.flatnonzero(v)
        if not len(first):
            never.append(name)
            continue
        for a, b in m.log.spans(name, False):
            if a > t[first[0]]:
                drops.append((a, b, name))
    out = []
    # Things that went away at the same moment probably have the same cause
    groups = []
    for a, b, name in sorted(drops):
        for g in groups[-3:]:
            if a - g[0][0] < 0.25 and abs(b - g[0][1]) < 1:
                g.append((a, b, name))
                break
        else:
            groups.append([(a, b, name)])
    kinds = {}
    for g in groups:
        kinds.setdefault(tuple(sorted({_short(n) for _, _, n in g})), []).append((g[0][0], max(b for _, b, _ in g), g))
    for who, times in kinds.items():
        during = [(a, b) for a, b, _ in times if m.overlap([(a, b)])]
        cameras = all(_is_camera(m, n) for _, _, g in times for _, _, n in g)
        signals = sorted({n for _, _, g in times for _, _, n in g})[:6]
        label = _join(who)
        if during:
            lost = total(m.overlap(during))
            detail = f"{lost:.1f} s in all while enabled."
            if len(who) > 6:
                detail += " All: " + ", ".join(who) + "."
            if len(who) >= 3 and not cameras:
                detail += (" They went together, so look for one cause: the CAN wiring or power that they share. "
                           + _still_there(m, during[0], signals))
            elif len(during) > 2 and not cameras:
                detail += " It kept coming back, which is typical of a loose connector or a damaged wire."
            many = f"{len(during)} times" if len(during) > 1 else "once"
            out.append(Finding(FAIL if not cameras or lost > 2 else WARN, "devices", f"{label} disconnected {many}", detail,
                               during, signals, {"disconnected_seconds": lost}))
        elif m.driving and any(a < m.driving[0][0] and b - a > 1 for a, b, _ in times) and not cameras:
            out.append(Finding(INFO, "devices", f"{label} disconnected before the match", "", [(a, b) for a, b, _ in times], signals))
    if never:
        cams = [n for n in never if _is_camera(m, n)]
        if cams:
            out.append(Finding(FAIL if m.driving else INFO, "devices", f"{_join(sorted(_short(n) for n in cams))} never connected", "", [], cams))
        rest = [n for n in never if n not in cams]
        if rest:
            out.append(Finding(INFO, "devices", f"Never connected: {_join(sorted(_short(n) for n in rest))}",
                               "Fine if the robot doesn't have these.", [], rest))
    return out


def _is_camera(m, name):
    return bool(re.search(r"camera|vision", name, re.I)) or name.rsplit("/", 1)[0] + "/RawResults/length" in m.log


def _short(name):
    corner = ("front left", "front right", "back left", "back right")
    s = name.strip("/").removesuffix("Connected").rstrip("/")
    s = re.sub(r"Drive/Module(\d)", lambda k: f"{corner[int(k[1])]} swerve" if int(k[1]) < 4 else k[0], s)
    return re.sub(r"([a-z])([A-Z])", r"\1 \2", s).replace("/", " ").replace("_", " ").lower()


def _join(items):
    items = list(items)
    if len(items) > 6:
        return f"{len(items)} devices ({', '.join(items[:4])}, ...)"
    return items[0].capitalize() if len(items) == 1 else (", ".join(items[:-1]) + " and " + items[-1]).capitalize()


def _still_there(m, span, gone):
    others = [n for n in m.log.names(r"Connected$") if not re.search("NTClients|Radio", n) and n not in gone
              and not _is_camera(m, n) and m.log.sample(n, span[0] + 0.05)[0] == 1]
    return f"Still connected then: {_join(_short(n) for n in others)}." if others else "Nothing else on CAN was still connected."


def frozen(m):
    """Values that freeze for a moment"""
    m.need_driving()
    clock = m.log.first("/RealOutputs/LoggedRobot/FullCycleMS", "/RealOutputs/LoggedRobot/UserCodeMS")
    parts = {f"/Drive/Module{i}/": [f"/Drive/Module{i}/{x}" for x in ("DriveVelocityRadPerSec", "DriveCurrentAmps", "TurnPosition")] for i in range(4)}
    parts["/Drive/Gyro/"] = ["/Drive/Gyro/YawPosition"]
    parts = {k: [n for n in v if n in m.log] for k, v in parts.items()}
    parts = {k: v for k, v in parts.items() if v}
    if not clock or not parts or "/Drive/Module0/DriveVelocityRadPerSec" not in m.log:
        raise CannotCheck("no swerve values or loop times in the log")
    loops, events = m.log.times(clock), []
    for part, names in parts.items():
        # Measurements always change a little while driving. If nothing changes for several loops, nothing arrives
        t = np.unique(np.concatenate([m.log.times(n) for n in names]))
        speed = f"{part if 'Module' in part else '/Drive/Module0/'}DriveVelocityRadPerSec"
        for i in np.flatnonzero(np.diff(t) > 0.09):
            a, b = t[i], t[i + 1]
            if np.searchsorted(loops, b - 0.001) - np.searchsorted(loops, a + 0.001) >= 4 and m.during([a])[0] and abs(m.log.sample(speed, [a])[0]) > 5:
                events.append((float(a), float(b), part))
    groups = []
    for a, b, part in sorted(events):
        if groups and a - groups[-1][0] < 0.06:
            groups[-1] = [groups[-1][0], max(b, groups[-1][1]), groups[-1][2] | {part}]
        else:
            groups.append([a, b, {part}])
    if not groups:
        return []
    together = [g for g in groups if len(g[2]) > 1]
    count = {p: sum(p in g[2] for g in groups) for p in parts}
    text = ", ".join(f"{_short(p + 'Connected')} {n} times" for p, n in count.items() if n) + ". They can still count as connected during this. "
    if together:
        text += f"{len(together)} times, several froze together, which points to wiring or power that they share. "
    text += "Often the first sign of a bad wire, before anything disconnects."
    groups.sort(key=lambda g: (-len(g[2]), g[0]))
    level = FAIL if together or len(groups) >= 3 else INFO
    return [Finding(level, "frozen", f"No new values from the gyro or swerve for a moment, {len(groups)} time{'s' * (len(groups) > 1)}", text, [(a, b) for a, b, _ in groups],
                    [parts[p][0] for p in count if count[p]], {"freezes": len(groups)})]


def can_bus(m):
    """CAN bus"""
    if "/SystemStats/CANBus/Utilization" not in m.log and (found := _systemcore_can(m)) is not None:
        return found
    m.need("/SystemStats/CANBus/Utilization")
    out = []
    bad = []
    data = {}
    for what in ("OffCount", "ReceiveErrorCount", "TransmitErrorCount"):
        name = f"/SystemStats/CANBus/{what}"
        if name not in m.log:
            continue
        t, v = m.log.get(name)
        data[what] = int(v.max())
        bad += [(what, int(b), float(a)) for a, b, before in zip(t, v, np.r_[0, v[:-1]]) if b > before]
    if bad:
        during = [x for x in bad if m.during([x[2]])[0]]
        off = any(w == "OffCount" for w, _, _ in bad)
        out.append(Finding(FAIL if off or during else WARN, "can_bus", "Errors on the roboRIO's CAN bus",
                           ", ".join(f"{w} reached {n}" for w, n in data.items() if n) + ". A healthy bus has none.",
                           [(t, t) for _, _, t in bad], [f"/SystemStats/CANBus/{w}" for w in data if data[w]], data))
    t, v = m.log.get("/SystemStats/CANBus/Utilization")
    k = m.during(t)
    if k.any() and np.percentile(v[k], 95) > 0.9:
        out.append(Finding(WARN, "can_bus", f"The roboRIO's CAN bus is {np.percentile(v[k], 95):.0%} full",
                           "Messages can arrive late above 90 %.", signals=["/SystemStats/CANBus/Utilization"]))
    return out


def _systemcore_can(m):
    """SystemCore (2027) has several buses and logs a percentage. Its limits are starting points: there are no 2027 match logs yet."""
    buses = [b for b in range(5) if m.log.count(f"/SystemStats/Network/CAN{b}/Utilization")]
    if not buses:
        return None
    m.need_driving()
    out = []
    for bus in buses:
        base = f"/SystemStats/Network/CAN{bus}"
        grid = m.grid(0.1)
        new, worse = 0, []
        for name in (f"{base}/RX/Errors", f"{base}/TX/Errors"):
            t, v = m.log.get(name) if name in m.log else ([], [])
            ups = [(float(a), int(b - c)) for a, b, c in zip(t[1:], v[1:], v) if b > c and m.during([a])[0]]
            new += sum(n for _, n in ups)
            worse += [(a, a) for a, _ in ups]
        if new >= 20:
            out.append(Finding(WARN, "can_bus", f"CAN bus s{bus} had {new} errors", "Look for a loose CAN wire or a missing terminator.",
                               sorted(worse), [f"{base}/RX/Errors", f"{base}/TX/Errors"]))
        load = m.log.sample(f"{base}/Utilization", grid, 0.0)
        if len(load) and np.percentile(load, 95) > 90:
            out.append(Finding(WARN, "can_bus", f"CAN bus s{bus} is {np.percentile(load, 95):.0f}% full", "Messages can arrive late above 90 %.",
                               signals=[f"{base}/Utilization"]))
    return out


def emergency_stop(m):
    """Emergency stop"""
    m.need("/DriverStation/EmergencyStop")
    spans = m.log.spans("/DriverStation/EmergencyStop")
    return [Finding(FAIL if m.on_field else WARN, "emergency_stop", "The robot was emergency stopped", "It needs a restart after that.", spans,
                    ["/DriverStation/EmergencyStop"])] if spans else []


def rio_power(m):
    """roboRIO 3.3 V and 5 V outputs"""
    m.need("/SystemStats/5vRail/CurrentFaults")
    out = []
    for rail in ("3v3", "5v"):
        t, v = m.log.get(f"/SystemStats/{rail}Rail/CurrentFaults")
        if len(v) and v.max() > v[0]:
            when = [(float(a), float(a)) for a, b, c in zip(t[1:], v[1:], v) if b > c]
            out.append(Finding(FAIL, "rio_power", f"The roboRIO's {rail.replace('v3', '.3')} V output was overloaded",
                               "Look for a short in a sensor or its wire.", when, [f"/SystemStats/{rail}Rail/Voltage"]))
    return out


def communication(m):
    """Driver station, radio and controllers"""
    m.need("/DriverStation/DSAttached")
    m.need_driving()
    out = []
    start, end = m.driving[0][0], m.driving[-1][1]
    gone = [(a, b) for a, b in m.log.spans("/DriverStation/DSAttached", False) if start < a < end]
    if gone:
        out.append(Finding(FAIL, "communication", f"Lost the driver station {len(gone)} times", f"{total(gone):.1f} s in all.", gone,
                           ["/DriverStation/DSAttached"]))
    t, v = m.log.get("/SystemStats/CommsDisableCount") if "/SystemStats/CommsDisableCount" in m.log else ([], [])
    when = [(float(a), float(a)) for a, b, c in zip(t[1:], v[1:], v) if b > c and m.during([a])[0]]
    if when and not gone:
        out.append(Finding(WARN, "communication", f"The robot was disabled for a moment, {len(when)} time{'s' * (len(when) > 1)}, because "
                           "driver station data stopped", "", when, ["/SystemStats/CommsDisableCount"], {"comms_disables": len(when)}))
    if "/RadioStatus/Connected" in m.log:
        lost = m.overlap([s for s in m.log.spans("/RadioStatus/Connected", False)])
        if lost:
            out.append(Finding(WARN, "communication", "Lost the connection to the radio", f"{total(lost):.1f} s while enabled.", lost,
                               ["/RadioStatus/Connected"]))
    for port in range(6):
        name = f"/DriverStation/Joystick{port}/Name"
        if name not in m.log:
            continue
        lost = m.overlap([s for s in m.log.spans(name, "") if s[0] > m.log.get(name)[0][0]], [(start, end)])
        if lost and any(m.log.get(name)[1]):
            out.append(Finding(FAIL if m.overlap(lost, m.teleop) else WARN, "communication", f"Controller {port} disconnected",
                               f"{total(lost):.1f} s in all.", lost, [name]))
    return out


def loop_time(m):
    """Robot code speed"""
    name = m.log.first("/RealOutputs/LoggedRobot/FullCycleMS", "/RealOutputs/LoggedRobot/UserCodeMS")
    if not name:
        raise CannotCheck("no loop times in the log")
    m.need_driving()
    t, v = m.log.get(name)
    k = m.during(t, m.driving)
    t, v = t[k], v[k]
    late, p95 = float(np.mean(v > 20)), float(np.percentile(v, 95))
    data = {"late_loops": late, "loop_ms_median": float(np.median(v)), "loop_ms_p95": p95, "loop_ms_max": float(v.max())}
    text = f"A loop takes {np.median(v):.0f} ms (middle), {p95:.0f} ms (slowest 5 %) and {v.max():.0f} ms at most. It should take under 20."
    stalls = [(float(a - b / 1000), float(a)) for a, b in zip(t, v) if b > 100]
    out = []
    if late > 0.25:
        slow = Counter()
        if "/RealOutputs/Console" in m.log:
            ct, cv = m.log.get("/RealOutputs/Console")
            for line in "\n".join(x for x, y in zip(cv, m.during(ct)) if y).splitlines():
                part = re.search(r"([\w $.\-]+(?:\.periodic|\.execute|\.updateValues|Periodic|\.run)\(\)): ([\d.]+)s", line)
                if part and not part[1].strip().endswith("robotPeriodic()"):
                    slow[part[1].strip()] += float(part[2])
        if slow:
            text += " In slow loops, the most time went to " + ", ".join(k for k, _ in slow.most_common(4)) + "."
        out.append(Finding(FAIL if late > 0.5 else WARN, "loop_time", f"{late:.0%} of robot loops are late", text, [], [name], data))
    if stalls:
        stalls.sort(key=lambda s: s[0] - s[1])
        out.append(Finding(WARN if any(b - a > 0.25 for a, b in stalls) else INFO, "loop_time",
                           f"The code stopped for over 100 ms, {len(stalls)} time{'s' * (len(stalls) > 1)}", "", stalls, [name], data))
    return out or [Finding(INFO, "loop_time", "Robot code speed", text, data=data)]


# Said in every healthy log
_NORMAL = re.compile(r"^NT: |loop overrun|overrun$|AdvantageKit\]|^\*+|Joystick \w+ \d+ on port|warmup|\(\): [\d.]+s$"
                     r"|printEpochs|printLoopOverrun|^Check /|RUST_BACKTRACE|Succesfully")


def console(m):
    """Errors that the code printed"""
    m.need("/RealOutputs/Console")
    t, v = m.log.get("/RealOutputs/Console")
    seen = {}
    for when, text in zip(t, v):
        lines = [x.strip() for x in text.splitlines()]
        for i, line in enumerate(lines):
            if _NORMAL.search(line) or not re.search(r"error|exception|panick|fail|warning|unable|timeout|not found|could not", line, re.I):
                continue
            key = re.sub(r"0x[0-9a-f]+|\d+(\.\d+)?", "#", line)[:120]
            seen.setdefault(key, [line, [], next((x for x in lines[i + 1:i + 6] if x.startswith("at frc")), "")])[1].append(float(when))
    out = []
    for line, when, where in seen.values():
        serious = re.search(r"exception|unhandled|crash", line, re.I) and not re.search(r"warning", line, re.I)
        level = FAIL if serious and m.during(when).any() else WARN if serious else INFO
        out.append(Finding(level, "console", f"Printed {len(when)} time{'s' * (len(when) > 1)}: {line[:170]}", where, [(x, x) for x in when[:20]],
                           ["/RealOutputs/Console"]))
    return sorted(out, key=lambda f: (f.level != FAIL, f.level != WARN))[:8]


def alerts(m):
    """Alerts from the code"""
    # SystemCore's CAN error counts have the same ending, but are numbers
    names = [n for n in m.log.names(r"/(errors|warnings)$") if m.log.types[n] == "string[]"]
    if not names:
        raise CannotCheck("no alerts in the log")
    m.need_driving()
    out = []
    start = m.driving[0][0]
    for name in names:
        t, v = m.log.get(name)
        ends = np.r_[t[1:], m.log.end]
        spans = {}
        for a, b, texts in zip(t, ends, v):
            for x in set(texts):
                x = re.sub(r"It's been \d+.*", "", x).strip()
                x = re.sub(r"\[([^\]]*)\]", lambda k: "[" + ", ".join(dict.fromkeys(k[1].split(", "))) + "]", x)  # Some lists repeat
                k = spans.setdefault(x, [])
                if k and k[-1][1] == a:
                    k[-1][1] = b
                else:
                    k.append([a, b])
        for text, when in spans.items():
            if re.search(r"disconnect", text, re.I) and re.search(r"camera|module|gyro", text, re.I):
                continue  # `devices` says this better
            during = m.overlap(when)
            if not during:
                continue
            old = when[0][0] < start - 1
            out.append(Finding(WARN if name.endswith("errors") and not old else INFO, "alerts", f"Alert: {text[:160]}",
                               f"Shown for {total(during):.0f} s while enabled" + (", and already before the match." if old else "."), during, [name]))
    return out[:10]


def motors(m):
    """Motor temperature and rollers that stopped"""
    temps = [n for n in m.log.names(r"Temp(erature|Celsius)$") if not re.search("PowerDist|SystemStats", n)]
    speeds = m.log.names(r"^/[^/]+/(Velocity|VelocityRps)$")
    if not temps and not speeds:
        raise CannotCheck("no motor temperatures or speeds in the log")
    out = []
    data = {}
    for name in temps:
        t, v = m.log.get(name)
        peak = np.array([np.max(x) if np.size(x) else 0 for x in v], float)
        celsius = peak - 273.15 if peak.max() > 200 else peak
        data[name.split("/")[1]] = round(float(celsius.max()))
        if celsius.max() >= 70:
            out.append(Finding(FAIL if celsius.max() >= 90 else WARN, "motors", f"{name.split('/')[1]} motor got hot: {celsius.max():.0f} °C", "",
                               runs(t, celsius >= 70, gap=5), [name]))
    grid = m.grid(0.02)
    for name in speeds if len(grid) else []:
        base = name.rsplit("/", 1)[0]
        kinds = set(m.log.get(f"{base}/ControlType")[1]) if f"{base}/ControlType" in m.log else set()
        if not kinds & {"CURRENT", "VELOCITY", "DUTYCYCLE", "VOLTAGE"}:
            continue  # Something that holds a position is supposed to push without moving
        amps_name = f"{base}/TorqueCurrent"
        if amps_name not in m.log:
            continue
        free = np.ones(len(grid), bool)
        if "POSITION" in kinds:
            kt, kv = m.log.get(f"{base}/ControlType")
            free = np.array([x != "POSITION" for x in kv])[np.maximum(np.searchsorted(kt, grid + 1e-7, "right") - 1, 0)]
        speed, amps = np.abs(m.log.sample(name, grid, 0.0)), np.abs(m.log.sample(amps_name, grid, 0.0))
        usual = np.percentile(speed[speed > 0.5], 75) if (speed > 0.5).sum() > 50 else 0
        if not usual:
            continue
        # Much current, and still nearly no speed after the time that it needs to spin up
        stuck = runs(grid, free & (amps > 35) & (speed < 0.1 * usual), 0.3, 0.05)
        if stuck:
            out.append(Finding(WARN, "motors", f"{base[1:]} stalled {len(stuck)} time{'s' * (len(stuck) > 1)}",
                               f"It pushed with over 35 A and hardly turned, {total(stuck):.1f} s in all. That is a jam, or something in the way.",
                               sorted(stuck, key=lambda s: s[0] - s[1]), [name, amps_name], {"stall_seconds": total(stuck)}))
    if data and not any("hot" in f.title for f in out):
        k = max(data, key=data.get)
        out.append(Finding(INFO, "motors", "Motor temperatures", f"Hottest: {k}, {data[k]} °C. Swerve motors aren't logged." if not
                           m.log.names(r"Module\d/.*Temp") else f"Hottest: {k}, {data[k]} °C.", data={"hottest_celsius": data[k]}))
    return out


def swerve(m):
    """Swerve modules doing what they are told"""
    wanted = m.log.first("/RealOutputs/SwerveStates/SetpointsOptimized")
    m.need("/RealOutputs/SwerveStates/SetpointsOptimized", "/RealOutputs/SwerveStates/Measured")
    m.need_driving()
    grid = m.grid(0.02)
    states = []
    for name in (wanted, "/RealOutputs/SwerveStates/Measured"):
        t, v = m.log.get(name)
        keep = [i for i, x in enumerate(v) if len(x) == 4]
        if not keep:
            raise CannotCheck("no swerve states while enabled")
        rows = np.array([v[i] for i in keep])
        states.append(rows[np.maximum(np.searchsorted(t[keep], grid + 1e-7, "right") - 1, 0)])
    want, got = states
    corner = ("front left", "front right", "back left", "back right")
    out = []
    # Steady driving only, so that the time a module needs to turn doesn't count
    still = np.ones(want.shape[:2], bool)
    for back in (5, 10):
        old = np.roll(want, back, 0)
        still &= (np.abs(np.angle(np.exp(1j * (want[..., 1] - old[..., 1])))) < 0.1) & (np.abs(want[..., 0] - old[..., 0]) < 0.4)
    still[:10] = False
    blocked, each = np.zeros(want.shape[:2], bool), {}
    for i in range(4):
        spans = runs(grid, (np.abs(want[:, i, 0]) > 1.0) & (np.abs(got[:, i, 0]) < 0.15), 0.7, 0.05)
        if spans:
            blocked[:, i] = m.during(grid, spans)
            each[i] = spans
    if each:
        spans = sorted((s for x in each.values() for s in x), key=lambda s: s[0] - s[1])
        amps = np.median(np.concatenate([np.abs(m.log.sample(f"/Drive/Module{i}/DriveCurrentAmps", grid[blocked[:, i]], 0.0)) for i in each]))
        worst, in_auto = spans[0][1] - spans[0][0], total(m.overlap(spans, m.auto))
        out.append(Finding(FAIL if in_auto > 1 else WARN if worst > 1.5 else INFO, "swerve",
                           f"{_join(corner[i] for i in each)} wheel{'s' * (len(each) > 1)} didn't turn when told to",
                           ", ".join(f"{corner[i]} {total(x):.1f} s" for i, x in each.items()) + f"; {worst:.1f} s at a time at most, and {in_auto:.1f} s in auto. "
                           f"Motor current was {amps:.0f} A (middle). " + ("It pushed, so something blocked it, such as a game piece or a field element."
                                                                         if amps > 30 else "That is little, so look at the motor's power and controller."),
                           spans, [wanted] + [f"/Drive/Module{i}/DriveCurrentAmps" for i in list(each)[:2]], {"blocked_wheel_seconds": total(spans), "blocked_wheel_seconds_auto": in_auto}))
    busy = still & (np.abs(want[..., 0]) > 1.0) & ~blocked
    turn = np.degrees(np.abs(np.angle(np.exp(1j * (want[..., 1] - got[..., 1])))))
    speed = got[..., 0] / np.where(np.abs(want[..., 0]) > 0.1, want[..., 0], 1)
    if busy.sum(0).min() < 100:
        return out or [Finding(INFO, "swerve", "Too little steady driving to compare the modules")]
    steer = [float(np.median(turn[busy[:, i], i])) for i in range(4)]
    ratio = [float(np.median(speed[busy[:, i], i])) for i in range(4)]
    for i in range(4):
        if steer[i] > 6:
            out.append(Finding(FAIL, "swerve", f"The {corner[i]} module points {steer[i]:.0f}° away from where it should",
                               "The others: " + ", ".join(f"{s:.1f}°" for j, s in enumerate(steer) if j != i) + ".", [], [wanted]))
        others = np.median([r for j, r in enumerate(ratio) if j != i])
        if ratio[i] < 0.75 * others:
            out.append(Finding(FAIL, "swerve", f"The {corner[i]} wheel is slow: {ratio[i]:.0%} of what it's told", f"The others: {others:.0%}.", [], [wanted]))
    for i in range(4):
        a, b = f"/Drive/Module{i}/TurnAbsolutePosition", f"/Drive/Module{i}/TurnPosition"
        if a not in m.log or b not in m.log:
            continue
        slow = np.abs(np.gradient(np.unwrap(got[:, i, 1]))) < 0.02
        d = np.degrees(np.angle(np.exp(1j * (m.log.sample(a, grid) - m.log.sample(b, grid)))))[slow]
        d = d[np.isfinite(d)]
        if len(d) > 200 and abs(np.median(d)) > 4:
            out.append(Finding(FAIL, "swerve", f"The {corner[i]} steering encoder disagrees with its motor by {abs(np.median(d)):.0f}°",
                               "The magnet moved, or gears slipped.", [], [a, b]))
    return out


def auto(m):
    """Autonomous"""
    if not m.auto:
        raise CannotCheck("no auto in this log")
    a, b = m.auto[-1]
    log = m.log
    out = []
    choice = next((str(m.log.get(n)[1][max(np.searchsorted(log.times(n), a) - 1, 0)]).strip() for n in log.names(r"/Auto Choices$")), None)
    if choice in ("", "None"):
        out.append(Finding(FAIL if m.on_field else INFO, "auto", "No auto was selected", "", [(a, a)], log.names(r"/Auto Choices$")))
    usual = 20.0 if a > 0 and str(m.latest("/RealMetadata/GitDate", "2026"))[:4] >= "2026" else 15.0
    if m.on_field and m.teleop and b - a < usual - 1:
        out.append(Finding(WARN, "auto", f"Auto was stopped after {b - a:.1f} s of {usual:.0f}", "Probably someone pressed A-stop or disabled the robot.",
                           [(b, b)], ["/DriverStation/Enabled"]))
    start = "/RealOutputs/Auto/StartPose"
    pose = log.first("/RealOutputs/Odometry/EstimatedPose", "/RealOutputs/Odometry/Robot")
    planned = [v for t, v in zip(*log.get(start)) if t <= a + 0.5 and not isinstance(v, str)] if start in log else []
    if planned and pose and choice not in ("", "None"):
        p, q = planned[-1], log.get(pose)
        now = q[1][max(np.searchsorted(q[0], a - 0.1) - 1, 0)]
        off, turned = np.hypot(*(now[:2] - p[:2])), abs(np.degrees(np.angle(np.exp(1j * (now[2] - p[2])))))
        if off > 0.3 or turned > 5:
            out.append(Finding(WARN, "auto", f"The robot thought it was {off * 100:.0f} cm and {turned:.0f}° from the auto's start",
                               "It was placed wrong, or the position estimate was wrong before auto.", [(a, a)], [start, pose]))
    late = log.first("/RealOutputs/Auto/Init Delay")
    if late and (d := float(np.max(log.get(late)[1]))) > 0.1:
        out.append(Finding(WARN, "auto", f"Auto started {d:.2f} s late", "", [(a, a + d)], [late]))
    state = "/RealOutputs/Auto/ResilientFollower/State"
    if state in log:
        paused = m.overlap(log.spans(state, "RECOVERING"), [(a, b)])
        err = log.first("/RealOutputs/Auto/ResilientFollower/TranslationalError")
        worst = 0.0
        if err:
            t, v = log.get(err)
            k = m.during(t, [(a, b)])
            worst = float(v[k].max()) if k.any() else 0.0
        if total(paused) > 1:
            out.append(Finding(FAIL if total(paused) > 3 else WARN, "auto", f"The auto stood still or fell behind for {total(paused):.1f} s",
                               f"The path follower stopped its clock to let the robot catch up. It was up to {worst:.2f} m off its path, "
                               "by its own estimate.", sorted(paused, key=lambda s: s[0] - s[1]), [state, err], {"auto_paused_seconds": total(paused)}))
        elif worst > 1.0:
            out.append(Finding(WARN, "auto", f"The robot was up to {worst:.2f} m off its path", "By its own estimate.", [], [err]))
    return out or [Finding(INFO, "auto", f"Auto {choice}" if choice else "Auto", f"Ran for {b - a:.1f} s.")]


CHECKS = [log_file, devices, frozen, brownouts, battery, can_bus, rio_power, emergency_stop, communication, loop_time, console, alerts, motors, swerve, auto]
