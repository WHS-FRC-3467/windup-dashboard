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


def code_values(battery="Battery 7", **state) -> dict:
    out = "/AdvantageKit/RealOutputs"
    return {
        "/DriverStation/ControlWord": control_word(**state),
        f"{out}/Battery/BatteryName": battery,
        f"{out}/Battery/RestingVoltageVolts": 12.9,
        f"{out}/Battery/MinVoltageVolts": float("nan"),
        f"{out}/Battery/EnabledSeconds": 0.0,
        f"{out}/Battery/EnergyWattHours": 1.5,
        f"{out}/PowerProfiler/BatteryVoltageVolts": 12.6,
    }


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
        subs: dict[int, list[str]] = {}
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
                            subs[p["subuid"]] = p["topics"]
                        elif m["method"] == "unsubscribe":
                            subs.pop(p["subuid"], None)
                for name in {t for topics in subs.values() for t in topics if t in self.values}:
                    value = self.values[name]
                    kind, type_id = TYPES[type(value)]
                    if name not in ids:
                        ids[name] = len(ids) + 1
                        params = {"name": name, "id": ids[name], "type": kind, "properties": {}}
                        ws.send(json.dumps([{"method": "announce", "params": params}]))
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
    args = parser.parse_args()
    state = {"enabled": args.enabled, "fms": args.fms}
    if not args.no_code:
        FakeServer(code_values(args.battery, **state), 5810)
    FakeServer(system_values(**state), 6810)
    print("Fake robot running on 127.0.0.1. Press Ctrl+C to stop.")
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
