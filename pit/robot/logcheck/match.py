"""What happened when in a log, and what a check can report about it."""
from dataclasses import dataclass, field

import numpy as np

FAIL, WARN, INFO = "FAIL", "WARN", "INFO"


@dataclass
class Finding:
    level: str
    check: str
    title: str
    detail: str = ""
    times: list = field(default_factory=list)  # [(from, to)] in log seconds, worst or first ones first
    signals: list = field(default_factory=list)  # What to look at next
    data: dict = field(default_factory=dict)  # The numbers behind it, to compare between matches


class CannotCheck(Exception):
    """The log doesn't have what a check needs. Never the same as passing."""


class Match:
    def __init__(self, log):
        self.log = log
        g = self.latest
        self.enabled = log.spans("/DriverStation/Enabled")
        auto = log.spans("/DriverStation/Autonomous")
        self.auto = [s for s in self.enabled if any(a <= s[0] < b for a, b in auto) and s[1] - s[0] > 1]
        self.teleop = [s for s in self.enabled if s not in self.auto and s[1] - s[0] > 1]
        self.driving = self.auto + self.teleop
        self.boot = log.times("/Timestamp")[:1].sum() if "/Timestamp" in log else log.start
        number, kind = g("/DriverStation/MatchNumber", 0), int(g("/DriverStation/MatchType", 0))
        self.event = g("/DriverStation/EventName", "") or "?"
        self.name = f"{('', 'P', 'Q', 'E')[kind] if kind < 4 else '?'}{number}" if kind else "no match"
        self.on_field = bool(np.any(log.get("/DriverStation/FMSAttached")[1])) if "/DriverStation/FMSAttached" in log else False

    def latest(self, name, default=None):
        """The last value that isn't empty. A signal such as the event name goes empty again in some logs."""
        if name not in self.log:
            return default
        values = [v for v in self.log.get(name)[1] if not (isinstance(v, str) and not v.strip()) and v != 0]
        return values[-1] if values else default

    @property
    def seconds(self):
        return sum(b - a for a, b in self.driving)

    def need(self, *names):
        missing = [n for n in names if n not in self.log]
        if missing:
            raise CannotCheck("not logged: " + ", ".join(missing))

    def need_driving(self):
        if not self.driving:
            raise CannotCheck("the robot was never enabled")

    def during(self, t, spans=None):
        """Which of these times are while enabled, or in other spans."""
        t = np.asarray(t, float)
        inside = np.zeros(len(t), bool)
        for a, b in self.enabled if spans is None else spans:
            inside |= (t >= a) & (t < b)
        return inside

    def overlap(self, spans, other=None):
        """The parts of these spans in which the robot was enabled."""
        out = [(max(a, c), min(b, d)) for a, b in spans for c, d in (self.driving if other is None else other)]
        return [(a, b) for a, b in out if b > a]

    def grid(self, step=0.02, spans=None):
        parts = [np.arange(a, b, step) for a, b in (self.driving if spans is None else spans)]
        return np.concatenate(parts) if parts else np.zeros(0)

    def when(self, t):
        for name, spans in (("auto", self.auto), ("teleop", self.teleop)):
            for a, b in spans:
                if a <= t <= b:
                    return f"{name} {t - a:.1f}s"
        if self.driving and t < min(a for a, _ in self.driving):
            return "before the match"
        if self.driving and t > max(b for _, b in self.driving):
            return "after the match"
        return "disabled"


def total(spans):
    return float(sum(b - a for a, b in spans))


def runs(t, flag, shortest=0.0, gap=0.0):
    """[(from, to)] where flag is true. Joins ones that are at most gap apart, then drops the short ones."""
    out = []
    for i in np.flatnonzero(flag):
        end = t[i + 1] if i + 1 < len(t) and t[i + 1] - t[i] < 0.5 else t[i]
        if out and t[i] - out[-1][1] <= gap + 1e-6:
            out[-1][1] = end
        else:
            out.append([t[i], end])
    return [(float(a), float(b)) for a, b in out if b - a >= shortest]
