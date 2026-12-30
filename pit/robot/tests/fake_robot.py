"""A small stand-in for the robot's two NetworkTables servers, for tests and for trying the screens.

    python tests/fake_robot.py            robot off the field with "Battery 7"
    python tests/fake_robot.py --fms      robot on the field

It answers with the topic names in windup_robot/reader.py. It is not proof that a real robot does.
"""

from __future__ import annotations

import argparse
import json
import threading
import time

import msgpack
from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve

TYPES = {bool: ("boolean", 0), float: ("double", 1), int: ("int", 2), str: ("string", 4), bytes: ("raw", 5)}


def control_word(enabled=False, fms=False) -> bytes:
    return (enabled << 58 | fms << 60 | 1 << 61).to_bytes(8, "little")


def system_control(enabled=False, fms=False) -> bytes:
    word = enabled | fms << 4 | 1 << 5
    return bytes([5 << 3, word])


def code_values(battery="Battery 7", missing=(), **state) -> dict:
    out = "/AdvantageKit/RealOutputs"
    return {
        "/DriverStation/ControlWord": control_word(**state),
        f"{out}/Battery/BatteryName": battery,
        f"{out}/Battery/RestingVoltageVolts": 12.9,
        f"{out}/Battery/MinVoltageVolts": float("nan"),
        f"{out}/Battery/EnabledSeconds": 0.0,
        f"{out}/Battery/EnergyWattHours": 1.5,
        f"{out}/PowerProfiler/BatteryVoltageVolts": 12.6,
        **{f"/AdvantageKit/{d}/Connected": d not in missing for d in DEVICES},
        "/AdvantageKit/SystemStats/NTClients/dashboard/Connected": True,
        **bus(0, rate=900.0, load=31.0),
        **bus(1),
    }


DEVICES = [f"Drive/Module{m}/{d}" for m in ("FrontLeft", "FrontRight", "BackLeft", "BackRight") for d in ("Drive", "Steer")]
DEVICES += ["Drive/Gyro", "Flywheel", "Hood", "Indexer", "Intake Linear", "Intake Roller", "Tower"]


def bus(i, rate=0.0, load=0.0, errors=0) -> dict:
    root = f"/AdvantageKit/SystemStats/Network/CAN{i}"
    return {f"{root}/InterfaceUp": True, f"{root}/Utilization": load, f"{root}/Framerate": rate,
            f"{root}/RX/Errors": errors, f"{root}/TX/Errors": 0}  # fmt: skip


def alert(level: int, name: str, text: str, group="Alerts", on=True) -> dict:
    root = f"/Netcomm/Alerts/{group}/{level}/{name}"
    return {f"{root}/active": 123456 if on else 0, f"{root}/text": text}


def system_values(**state) -> dict:
    return {
        "/Netcomm/Control/ControlData": system_control(**state),
        "/Netcomm/Status/HasUserCode": True,
        "/sys/battery": 12.7,
        "/sys/cpu": 14.0,
        "/sys/temp": 41.0,
        "/sys/storageavail": 21_400_000_000,
        "/sys/storagetotal": 32_000_000_000,
        "/sys/osver": "fake",
    }


class FakeServer:
    """One NT4 server. Sends each subscribed topic five times a second. `received` keeps every request."""

    def __init__(self, values: dict, port: int = 0):
        self.values = values
        self.received: list[dict] = []
        self._unplugged = threading.Event()
        self._server = serve(self._client, "127.0.0.1", port, subprotocols=["v4.1.networktables.first.wpi.edu"])
        self.port = self._server.socket.getsockname()[1]
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def stop(self) -> None:
        """Like pulling the cable: open connections go silent and new ones fail."""
        self._unplugged.set()
        self._server.shutdown()

    def _client(self, ws) -> None:
        subs: dict[int, dict] = {}
        ids: dict[str, int] = {}
        try:
            while not self._unplugged.wait(0):
                try:
                    message = ws.recv(timeout=0.2)
                except TimeoutError:
                    message = None
                if isinstance(message, bytes):  # time sync
                    _, _, _, sent = msgpack.unpackb(message)
                    ws.send(msgpack.packb([-1, int(time.time() * 1e6), 2, sent]))
                elif message:
                    for m in json.loads(message):
                        self.received.append(m)
                        p = m["params"]
                        if m["method"] == "subscribe":
                            subs[p["subuid"]] = p
                        elif m["method"] == "unsubscribe":
                            subs.pop(p["subuid"], None)
                wanted: dict[str, bool] = {}  # topic to whether its value is wanted, or only its name
                for p in subs.values():
                    o = p["options"]
                    for name in list(self.values):
                        if name in p["topics"] or (o["prefix"] and name.startswith(tuple(p["topics"]))):
                            wanted[name] = wanted.get(name, False) or not o["topicsonly"]
                for name, send_value in wanted.items():
                    value = self.values[name]
                    kind, type_id = TYPES[type(value)]
                    if name not in ids:
                        ids[name] = len(ids) + 1
                        params = {"name": name, "id": ids[name], "type": kind, "properties": {}}
                        ws.send(json.dumps([{"method": "announce", "params": params}]))
                    if send_value:
                        ws.send(msgpack.packb([ids[name], int(time.time() * 1e6), type_id, value]))
            time.sleep(10)  # stay silent instead of saying goodbye
        except ConnectionClosed:
            pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--fms", action="store_true")
    parser.add_argument("--enabled", action="store_true")
    parser.add_argument("--no-code", action="store_true", help="only SystemCore answers")
    parser.add_argument("--battery", default="Battery 7", help="the name on the battery's tag")
    parser.add_argument("--missing", action="append", default=[], help="a device to show as unplugged, like Hood")
    args = parser.parse_args()
    state = {"enabled": args.enabled, "fms": args.fms}
    if not args.no_code:
        FakeServer(code_values(args.battery, args.missing, **state), 5810)
    alerts = {}
    for d in args.missing:
        alerts |= alert(0, f"motor_{d}_disconnect", f"{d} is disconnected!")
    FakeServer(system_values(**state) | alerts, 6810)
    print("Fake robot running on 127.0.0.1. Press Ctrl+C to stop.")
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
