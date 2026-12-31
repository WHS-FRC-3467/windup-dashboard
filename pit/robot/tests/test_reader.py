import re
import time
from pathlib import Path

import pytest

from tests.fake_robot import FakeServer, code_values, control_word, system_control, system_values
from windup_robot import reader as reader_module
from windup_robot.nt4 import NT4Client
from windup_robot.reader import RobotReader, decode_control_word, decode_system_control, number


def wait_for(check, seconds=6.0):
    end = time.time() + seconds
    while time.time() < end:
        result = check()
        if result:
            return result
        time.sleep(0.05)
    raise AssertionError("timed out")


@pytest.fixture
def robot():
    made = []

    def make(code=None, system=None):
        code_server = FakeServer(code) if code is not None else None
        system_server = FakeServer(system) if system is not None else None
        r = RobotReader(
            NT4Client(code_server.port if code_server else 1), NT4Client(system_server.port if system_server else 1)
        )
        r.start("127.0.0.1")
        made.extend(x for x in (r, code_server, system_server) if x)
        return r, code_server, system_server

    yield make
    for x in made:
        x.stop()


def test_reads_battery_and_system(robot):
    r, _, _ = robot(code_values(), system_values())

    def ready():
        report = r.read()
        return report if report["battery"]["name"] and report["system"]["osVersion"] else None

    report = wait_for(ready)
    assert report["codeConnected"] and report["systemConnected"]
    assert report["enabled"] is False and report["fmsAttached"] is False
    assert report["battery"]["volts"] == 12.7
    assert report["battery"]["name"] == "Battery 7"
    assert report["battery"]["minVolts"] is None  # NaN until the robot has been enabled
    assert report["system"]["storageFreeBytes"] == 21_400_000_000


def test_voltage_falls_back_to_robot_code(robot):
    r, _, _ = robot(code_values())
    assert wait_for(lambda: r.read()["battery"]["volts"]) == 12.6


def test_on_field_never_asks_for_pit_topics(robot):
    r, code, system = robot(code_values(fms=True), system_values(fms=True))
    report = wait_for(lambda: (x := r.read())["fmsAttached"] and x)
    time.sleep(1)
    report = r.read()
    assert report["battery"]["volts"] is None and report["battery"]["name"] is None
    asked = {t for s in (code, system) for m in s.received for t in m["params"].get("topics", [])}
    assert asked == {reader_module.CONTROL_WORD, reader_module.SYSTEM_CONTROL}


def test_going_on_field_stops_reading(robot):
    r, code, system = robot(code_values(), system_values())
    wait_for(lambda: r.read()["battery"]["name"])
    system.values["/Netcomm/Control/ControlData"] = system_control(fms=True)  # one server is enough
    wait_for(lambda: r.read()["fmsAttached"])
    assert r.read()["battery"]["name"] is None
    wait_for(lambda: any(m["method"] == "unsubscribe" for m in code.received))
    system.values["/Netcomm/Control/ControlData"] = system_control()
    assert wait_for(lambda: r.read()["battery"]["name"]) == "Battery 7"


def test_unplugging_clears_everything(robot):
    r, code, system = robot(code_values(), system_values())
    wait_for(lambda: r.read()["battery"]["name"])
    code.stop()
    system.stop()
    report = wait_for(lambda: not (x := r.read())["codeConnected"] and not x["systemConnected"] and x)
    assert report["battery"]["name"] is None and report["battery"]["volts"] is None and report["enabled"] is None


def test_never_publishes(robot):
    r, code, system = robot(code_values(), system_values())
    wait_for(lambda: r.read()["battery"]["name"])
    assert {m["method"] for s in (code, system) for m in s.received} <= {"subscribe", "unsubscribe"}
    source = "".join(p.read_text() for p in Path(reader_module.__file__).parent.glob("*.py"))
    assert not re.search(r'"(publish|setproperties)"', source)


def test_decoders():
    assert decode_control_word(control_word(enabled=True)) == {"enabled": True, "fms": False}
    assert decode_system_control(system_control(enabled=True, fms=True)) == {"enabled": True, "fms": True}
    assert decode_control_word(b"\x00") is None
    assert decode_system_control(b"\x28\x80") is None  # cut off
    assert number(float("nan")) is None and number(True) is None and number(12) == 12.0
