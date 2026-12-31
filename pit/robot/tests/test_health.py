import time

from tests.fake_robot import DEVICES, alert, bus, code_values, system_values
from tests.test_reader import robot, wait_for  # noqa: F401
from windup_robot.reader import alert_level, is_device


def test_devices_buses_and_alerts(robot):  # noqa: F811
    alerts = (
        alert(0, "motor_Drive/ModuleFrontLeft/Drive_disconnect", "Front left drive is disconnected!")
        | alert(1, "Battery_reused", "Battery 7 already ran for 150 s")
        | alert(0, "motor_Hood_disconnect", "Hood is disconnected!", on=False)
        | alert(1, 'Talon FX 9 ("can_s0") Fault_RotorFault1', "Rotor fault", group="CTRE")
        | alert(0, 'Talon FX 9 ("can_s0") StickyFault_Hardware', "Sticky", group="CTRE")
    )
    r, code, _ = robot(code_values(missing=["Hood"]), system_values() | alerts)
    report = wait_for(lambda: (x := r.read()) and len(x["devices"]) == len(DEVICES) and x["buses"] and x["alerts"] and x)
    assert [d["name"] for d in report["devices"] if not d["connected"]] == ["Hood"]
    assert report["buses"] == [{"name": "can_s0", "up": True, "load": 31.0, "newErrors": 0}]  # nothing is on can_s1
    assert [(a["level"], a["text"]) for a in report["alerts"]] == [
        ("high", "Front left drive is disconnected!"),
        ("high", "Rotor fault"),
        ("medium", "Battery 7 already ran for 150 s"),
        ("medium", "Sticky"),
    ]
    # Only errors since we connected count, and a bus that goes silent stays listed.
    code.values.update(bus(0, rate=0.0, load=0.0, errors=4))
    assert wait_for(lambda: (b := r.read()["buses"][0])["newErrors"] and b)["newErrors"] == 4
    code.values["/AdvantageKit/Hood/Connected"] = True
    wait_for(lambda: all(d["connected"] for d in r.read()["devices"]))


def test_old_errors_do_not_count(robot):  # noqa: F811
    r, _, _ = robot(code_values() | bus(0, rate=500.0, errors=99), system_values())
    assert wait_for(lambda: r.read()["buses"])[0]["newErrors"] == 0


def test_everything_stops_on_the_field(robot):  # noqa: F811
    from tests.fake_robot import control_word

    r, code, _ = robot(code_values(), system_values() | alert(0, "x", "X"))
    wait_for(lambda: (x := r.read())["devices"] and x["alerts"] and x["buses"])
    code.values["/DriverStation/ControlWord"] = control_word(fms=True)
    report = wait_for(lambda: (x := r.read())["fmsAttached"] and x)
    report = r.read()
    assert report["devices"] == [] and report["alerts"] == [] and report["buses"] == []
    code.values["/DriverStation/ControlWord"] = control_word()
    time.sleep(0.5)
    wait_for(lambda: len(r.read()["devices"]) == len(DEVICES))


def test_names():
    assert is_device("/AdvantageKit/Intake Linear/Connected")
    assert not is_device("/AdvantageKit/SystemStats/NTClients/x/Connected")
    assert not is_device("/AdvantageKit/Hood/Position")
    assert alert_level("/Netcomm/Alerts/Alerts/2/a/b/active") == "low"
    assert alert_level("/Netcomm/Alerts/Alerts/2/a/b/text") is None
