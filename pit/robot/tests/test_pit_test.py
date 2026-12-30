import json

from tests.fake_robot import PIT_TEST, code_values, control_word, pit_report, system_values
from tests.test_reader import robot, wait_for  # noqa: F401
from windup_robot.reader import json_object


def test_pit_test_is_passed_on_until_the_field(robot):  # noqa: F811
    sent = pit_report(5, 3.0)
    r, code, _ = robot(code_values() | {PIT_TEST: json.dumps(sent)}, system_values())
    assert wait_for(lambda: r.read()["pitTest"]) == sent
    code.values["/DriverStation/ControlWord"] = control_word(fms=True)
    wait_for(lambda: r.read()["fmsAttached"])
    assert r.read()["pitTest"] is None


def test_bad_text_is_ignored():
    assert [json_object(v) for v in (None, "", "{", "[1]", 3, "[" * 100_000)] == [None] * 6
