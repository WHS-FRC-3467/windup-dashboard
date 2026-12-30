"""Reads the robot over NetworkTables. It only subscribes: nothing here can control the robot.

Two servers are read:

* Port 5810, robot code: whether the robot is enabled, and what W8-Library logs through AdvantageKit:
  battery values, whether each device is connected, and SystemCore's CAN bus statistics.
* Port 6810, SystemCore itself: health that is there even when robot code isn't running, and the
  alerts that robot code raises.

On the field, only the topics that say whether the robot is on the field stay subscribed.
The control word layouts and the SystemCore topic names come from HOTWire (see nt4.py).
"""

from __future__ import annotations

import json
import math
import re

from .nt4 import NT4Client

CODE_PORT = 5810
SYSTEM_PORT = 6810

CONTROL_WORD = "/DriverStation/ControlWord"
SYSTEM_CONTROL = "/Netcomm/Control/ControlData"
USER_CODE = "/Netcomm/Status/HasUserCode"

OUTPUTS = "/AdvantageKit/RealOutputs"
BATTERY = f"{OUTPUTS}/Battery"
PROFILER_VOLTS = f"{OUTPUTS}/PowerProfiler/BatteryVoltageVolts"
PIT_TEST = f"{OUTPUTS}/PitTest/Report"
CODE_TOPICS = [
    f"{BATTERY}/BatteryName",
    f"{BATTERY}/RestingVoltageVolts",
    f"{BATTERY}/MinVoltageVolts",
    f"{BATTERY}/EnabledSeconds",
    f"{BATTERY}/EnergyWattHours",
    PROFILER_VOLTS,
    PIT_TEST,
]
# AdvantageKit logs every device's inputs with a "Connected" value. Its own list of dashboards doesn't count.
AKIT = "/AdvantageKit/"
NOT_DEVICES = (f"{AKIT}SystemStats/", f"{AKIT}RealOutputs/", f"{AKIT}ReplayOutputs/", f"{AKIT}DriverStation/")
BUSES = 5  # can_s0 to can_s4
BUS = f"{AKIT}SystemStats/Network/CAN"
BUS_VALUES = ("InterfaceUp", "Utilization", "Framerate", "RX/Errors", "TX/Errors")
CODE_TOPICS += [f"{BUS}{i}/{v}" for i in range(BUSES) for v in BUS_VALUES]

ALERTS = "/Netcomm/Alerts/"
# /Netcomm/Alerts/<group>/<level>/<name>/active, where the name can have slashes in it.
_ALERT = re.compile(r"^/Netcomm/Alerts/(?P<group>.+?)/(?P<level>\d+)/(?P<name>.+)/active$")
LEVELS = {0: "high", 1: "medium", 2: "low"}
SHOWN = 100  # more than this would be a mistake, not information
SYSTEM_TOPICS = [
    USER_CODE,
    "/sys/battery",
    "/sys/cpu",
    "/sys/temp",
    "/sys/storageavail",
    "/sys/storagetotal",
    "/sys/osver",
]


def decode_control_word(raw) -> dict | None:
    """Robot code's 2027 struct:ControlWord: 8 bytes, bit 58 enabled, bit 60 on the field."""
    if not isinstance(raw, (bytes, bytearray)) or len(raw) < 8:
        return None
    word = int.from_bytes(bytes(raw[:8]), "little")
    return {"enabled": bool(word >> 58 & 1), "fms": bool(word >> 60 & 1)}


def _varint(data: bytes, i: int) -> tuple[int, int]:
    value = shift = 0
    while True:
        byte = data[i]
        i += 1
        value |= (byte & 0x7F) << shift
        shift += 7
        if byte < 0x80:
            return value, i


def decode_system_control(raw) -> dict | None:
    """SystemCore's ProtobufControlData: field 5, bit 0 enabled, bit 4 on the field."""
    if not isinstance(raw, (bytes, bytearray)):
        return None
    data, i, word = bytes(raw), 0, 0
    try:
        while i < len(data):
            key, i = _varint(data, i)
            wire = key & 7
            if wire == 0:
                value, i = _varint(data, i)
                if key >> 3 == 5:
                    word = value
            elif wire == 1:
                i += 8
            elif wire == 2:
                length, i = _varint(data, i)
                i += length
            elif wire == 5:
                i += 4
            else:
                return None
    except IndexError:
        return None
    if i != len(data):
        return None
    return {"enabled": bool(word & 1), "fms": bool(word >> 4 & 1)}


def number(value) -> float | None:
    """A real number, or None. Robot code logs NaN for values it doesn't have yet."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def text(value) -> str | None:
    return value.strip() or None if isinstance(value, str) else None


def json_object(value) -> dict | None:
    """Robot code sends the whole pit test as one JSON text. The pit server checks what is in it."""
    try:
        parsed = json.loads(value) if isinstance(value, str) and len(value) < 200_000 else None
    except (ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None


def is_device(topic: str) -> bool:
    return topic.startswith(AKIT) and topic.endswith("/Connected") and not topic.startswith(NOT_DEVICES)


def alert_level(topic: str) -> str | None:
    """How bad an alert is, or None if the topic isn't one.

    CTRE's own levels don't follow how bad a fault is, so those go by kind, as HOTWire does: a missing
    device or a fault happening now is serious, and a sticky fault or a reset is worth a look.
    """
    m = _ALERT.match(topic)
    if not m:
        return None
    if m["group"] == "CTRE":
        kind = m["name"].rsplit(" ", 1)[-1]
        return "high" if kind == "IsConnected" or kind.startswith("Fault_") else "medium"
    return LEVELS.get(int(m["level"]), "low")


class _Server:
    """One NetworkTables server, with topics that are dropped while the robot is on the field.

    `browse` is a prefix whose topic names are listed without their values, and `prefix` one whose values are read.
    """

    def __init__(self, client: NT4Client, always: list[str], pit_only: list[str], browse="", prefix=""):
        self.client = client
        self._always = always
        self._pit_only = pit_only
        self._browse = browse
        self._prefix = prefix
        self._uids: list[int] = []
        self._extra: set[str] = set()
        client.subscribe(always, periodic=0.25)

    def set_on_field(self, on_field: bool) -> None:
        if on_field and self._uids:
            for uid in self._uids:
                self.client.unsubscribe(uid)
            self._uids = []
            self._extra = set()
        elif not on_field and not self._uids:
            self._uids = [self.client.subscribe(self._pit_only, periodic=0.5)]
            if self._browse:
                self._uids.append(self.client.subscribe([self._browse], prefix=True, topics_only=True))
            if self._prefix:
                self._uids.append(self.client.subscribe([self._prefix], prefix=True, periodic=0.5))

    def names(self) -> list[str]:
        return [t.name for t in self.client.topics()] if self.client.connected and self._uids else []

    def also_read(self, topics: list[str]) -> None:
        """Start reading topics that were found by browsing."""
        new = [t for t in topics if t not in self._extra]
        if new and self._uids:
            self._extra.update(new)
            self._uids.append(self.client.subscribe(new, periodic=0.5))

    def get(self, topic: str):
        """The latest value, or None if disconnected or not subscribed."""
        if not self.client.connected or (topic not in self._always and not self._uids):
            return None
        return self.client.get(topic)


class RobotReader:
    def __init__(self, code: NT4Client | None = None, system: NT4Client | None = None):
        self._code = _Server(code or NT4Client(CODE_PORT), [CONTROL_WORD], CODE_TOPICS, browse=AKIT)
        self._system = _Server(system or NT4Client(SYSTEM_PORT), [SYSTEM_CONTROL], SYSTEM_TOPICS, prefix=ALERTS)
        self._errors: dict[int, float] = {}
        self._errors_since = 0.0

    def start(self, host: str) -> None:
        self._code.client.start([host])
        self._system.client.start([host])

    def stop(self) -> None:
        self._code.client.stop()
        self._system.client.stop()

    def _devices(self) -> list[dict]:
        names = sorted(t for t in self._code.names() if is_device(t))[:SHOWN]
        self._code.also_read(names)
        found = [(t, self._code.get(t)) for t in names]
        # A device is listed once its value arrives, so it never flashes up as missing.
        return [
            {"name": t[len(AKIT) : -len("/Connected")], "connected": v} for t, v in found if isinstance(v, bool)
        ]

    def _buses(self) -> list[dict]:
        if self._code.client.connect_time != self._errors_since:
            self._errors_since = self._code.client.connect_time
            self._errors = {}
        buses = []
        for i in range(BUSES):
            up, load, rate, rx, tx = (self._code.get(f"{BUS}{i}/{v}") for v in BUS_VALUES)
            counts = [number(rx), number(tx)]
            # Buses with nothing on them have no traffic. One that had traffic stays listed if it goes quiet.
            if not isinstance(up, bool) or None in counts or not (number(rate) or i in self._errors):
                continue
            total = sum(counts)
            start = self._errors.setdefault(i, total)
            buses.append({"name": f"can_s{i}", "up": up, "load": number(load), "newErrors": max(0, total - start)})
        return buses

    def _alerts(self) -> list[dict]:
        alerts = []
        for topic in self._system.names():
            level = alert_level(topic)
            # Active is the time the alert went on, or 0.
            if level is None or not number(self._system.get(topic)):
                continue
            words = text(self._system.get(topic[: -len("active")] + "text"))
            alerts.append({"level": level, "text": (words or _ALERT.match(topic)["name"])[:300]})
        order = list(LEVELS.values())
        return sorted(alerts, key=lambda a: (order.index(a["level"]), a["text"]))[:SHOWN]

    def read(self) -> dict:
        """One report for the pit server. The shape is robotReportSchema in shared/state.ts."""
        code, system = self._code, self._system
        words = [decode_control_word(code.get(CONTROL_WORD)), decode_system_control(system.get(SYSTEM_CONTROL))]
        known = [w for w in words if w is not None]
        # Either server saying "on the field" is enough to stop reading.
        on_field = any(w["fms"] for w in known)
        connected = code.client.connected or system.client.connected
        # Start reading pit-only topics once a server says the robot is off the field, never on a guess.
        if known or not connected:
            for server in (code, system):
                server.set_on_field(on_field or not known)

        volts = number(system.get("/sys/battery"))
        if volts is None:
            volts = number(code.get(PROFILER_VOLTS))
        user_code = system.get(USER_CODE)
        return {
            "codeConnected": code.client.connected,
            "systemConnected": system.client.connected,
            "enabled": known[0]["enabled"] if known else None,
            "fmsAttached": on_field if known else None,
            "robotCodeRunning": user_code if isinstance(user_code, bool) else None,
            "battery": {
                "volts": volts,
                "name": text(code.get(f"{BATTERY}/BatteryName")),
                "restingVolts": number(code.get(f"{BATTERY}/RestingVoltageVolts")),
                "minVolts": number(code.get(f"{BATTERY}/MinVoltageVolts")),
                "enabledSeconds": number(code.get(f"{BATTERY}/EnabledSeconds")),
                "energyWattHours": number(code.get(f"{BATTERY}/EnergyWattHours")),
            },
            "system": {
                "cpuPercent": number(system.get("/sys/cpu")),
                "tempC": number(system.get("/sys/temp")),
                "storageFreeBytes": number(system.get("/sys/storageavail")),
                "storageTotalBytes": number(system.get("/sys/storagetotal")),
                "osVersion": text(system.get("/sys/osver")),
            },
            "devices": self._devices(),
            "buses": self._buses(),
            "alerts": self._alerts(),
            "pitTest": json_object(code.get(PIT_TEST)),
        }
