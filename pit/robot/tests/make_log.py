"""Writes small robot logs shaped like the real ones."""

import struct


class LogMaker:
    def __init__(self):
        self.data = bytearray(b"WPILOG\x00\x01" + struct.pack("<I", 12) + b"AdvantageKit")
        self.ids: dict[str, tuple[int, str]] = {}

    def _record(self, entry: int, t: float, payload: bytes):
        us = round(t * 1e6)
        self.data += bytes([1 | 3 << 2 | 7 << 4]) + struct.pack("<HIQ", entry, len(payload), us) + payload

    def put(self, name: str, t: float, value, kind: str | None = None, unit: str = ""):
        kind = kind or {bool: "boolean", int: "int64", float: "double", str: "string", list: "string[]"}[type(value)]
        if name not in self.ids:
            self.ids[name] = (len(self.ids) + 1, kind)
            meta = '{"source":"AdvantageKit"' + (f',"unit":"{unit}"' if unit else "") + "}"
            texts = b"".join(struct.pack("<I", len(s.encode())) + s.encode() for s in ("/" + name, kind, meta))
            self._record(0, t, b"\x00" + struct.pack("<I", self.ids[name][0]) + texts)
        payload = {
            "boolean": lambda: bytes([value]),
            "int64": lambda: struct.pack("<q", value),
            "double": lambda: struct.pack("<d", value),
            "double[]": lambda: struct.pack(f"<{len(value)}d", *value),
            "string": lambda: value.encode(),
            "string[]": lambda: struct.pack("<I", len(value))
            + b"".join(struct.pack("<I", len(s.encode())) + s.encode() for s in value),
        }[kind]()
        self._record(self.ids[name][0], t, payload)


def match_2027() -> LogMaker:
    """A qualification match on SystemCore: enabled from 100 s to 120 s and from 123 s to 263 s."""
    m = LogMaker()
    m.put("Timestamp", 10.0, 10)
    m.put("DriverStation/Enabled", 10.0, False)
    m.put("DriverStation/FMSAttached", 10.0, False)
    m.put("SystemStats/EpochTimeValid", 10.0, False)
    m.put("SystemStats/EpochTime", 10.0, 5_000_000.0)
    m.put("SystemStats/BatteryVoltage", 10.0, 12.7, unit="Volt")
    m.put("SystemStats/Faults/Brownout", 10.0, False)
    m.put("Drive/ModuleFrontLeft/Drive/Connected", 10.0, True)
    m.put("Intake/Connected", 10.0, False)
    m.put("Intake/Connected", 12.0, True)
    m.put("Intake/Temperature", 10.0, 303.15, unit="Kelvin")
    m.put("Intake/SupplyCurrent", 10.0, 0.0, unit="Amp")
    m.put("SystemStats/Network/CAN0/Utilization", 10.0, 55.0)
    m.put("SystemStats/Network/CAN0/RX/Errors", 10.0, 7)
    m.put("SystemStats/Network/CAN3/Utilization", 10.0, 0.0)
    m.put("RealOutputs/Battery/BatteryName", 11.0, "Battery 7")
    m.put("RealOutputs/PowerProfiler/CurrentAmps", 11.0, 0.0)
    m.put("SystemStats/EpochTimeValid", 60.0, True)
    m.put("SystemStats/EpochTime", 60.0, 1_804_000_000_000_000.0)
    m.put("DriverStation/EventName", 80.0, "NJFLA")
    m.put("DriverStation/MatchType", 80.0, 2)
    m.put("DriverStation/MatchNumber", 80.0, 12)
    m.put("DriverStation/ReplayNumber", 80.0, 1)
    m.put("DriverStation/FMSAttached", 80.0, True)
    m.put("DriverStation/Enabled", 100.0, True)
    m.put("Intake/SupplyCurrent", 100.0, 20.0)
    m.put("RealOutputs/PowerProfiler/CurrentAmps", 100.0, 90.0)
    m.put("SystemStats/BatteryVoltage", 100.0, 9.0)
    m.put("DriverStation/Enabled", 120.0, False)
    m.put("DriverStation/Enabled", 123.0, True)
    m.put("SystemStats/BatteryVoltage", 150.0, 6.4)
    m.put("SystemStats/Faults/Brownout", 150.0, True)
    m.put("RealOutputs/Alerts/errors", 160.0, ["Intake is Disconnected!"])
    m.put("Intake/Connected", 160.0, False)
    m.put("Intake/Connected", 161.5, True)
    m.put("RealOutputs/Alerts/errors", 161.5, [])
    m.put("SystemStats/Faults/Brownout", 150.5, False)
    m.put("SystemStats/BatteryVoltage", 151.0, 9.5)
    m.put("Intake/Temperature", 200.0, 343.15)
    m.put("SystemStats/Network/CAN0/RX/Errors", 210.0, 30)
    m.put("DriverStation/Enabled", 263.0, False)
    m.put("Intake/Connected", 265.0, False)
    # The field moves on to the next match before the robot is switched off.
    m.put("DriverStation/MatchNumber", 270.0, 13)
    m.put("SystemStats/BatteryVoltage", 266.0, 12.1)
    m.put("Timestamp", 290.0, 290)
    return m
