"""Reads the robot over NetworkTables. It only subscribes: nothing here can control the robot.

Two servers are read:

* Port 5810, robot code: whether the robot is enabled, and the battery values that the
  BatteryReader code in W8-Library logs through AdvantageKit.
* Port 6810, SystemCore itself: health that is there even when robot code isn't running.

On the field, only the topics that say whether the robot is on the field stay subscribed.
The control word layouts and the SystemCore topic names come from HOTWire (see nt4.py).
"""

from __future__ import annotations

import math

from .nt4 import NT4Client

CODE_PORT = 5810
SYSTEM_PORT = 6810

CONTROL_WORD = "/DriverStation/ControlWord"
SYSTEM_CONTROL = "/Netcomm/Control/ControlData"
USER_CODE = "/Netcomm/Status/HasUserCode"

OUTPUTS = "/AdvantageKit/RealOutputs"
BATTERY = f"{OUTPUTS}/Battery"
PROFILER_VOLTS = f"{OUTPUTS}/PowerProfiler/BatteryVoltageVolts"
CODE_TOPICS = [
    f"{BATTERY}/BatteryName",
    f"{BATTERY}/RestingVoltageVolts",
    f"{BATTERY}/MinVoltageVolts",
    f"{BATTERY}/EnabledSeconds",
    f"{BATTERY}/EnergyWattHours",
    PROFILER_VOLTS,
]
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


class _Server:
    """One NetworkTables server, with topics that are dropped while the robot is on the field."""

    def __init__(self, client: NT4Client, always: list[str], pit_only: list[str]):
        self.client = client
        self._pit_only = pit_only
        self._uid: int | None = None
        client.subscribe(always, periodic=0.25)

    def set_on_field(self, on_field: bool) -> None:
        if on_field and self._uid is not None:
            self.client.unsubscribe(self._uid)
            self._uid = None
        elif not on_field and self._uid is None:
            self._uid = self.client.subscribe(self._pit_only, periodic=0.5)

    def get(self, topic: str):
        """The latest value, or None if disconnected or not subscribed."""
        if not self.client.connected or (topic in self._pit_only and self._uid is None):
            return None
        return self.client.get(topic)


class RobotReader:
    def __init__(self, code: NT4Client | None = None, system: NT4Client | None = None):
        self._code = _Server(code or NT4Client(CODE_PORT), [CONTROL_WORD], CODE_TOPICS)
        self._system = _Server(system or NT4Client(SYSTEM_PORT), [SYSTEM_CONTROL], SYSTEM_TOPICS)

    def start(self, host: str) -> None:
        self._code.client.start([host])
        self._system.client.start([host])

    def stop(self) -> None:
        self._code.client.stop()
        self._system.client.stop()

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
        }
