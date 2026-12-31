import gzip
import json
import lzma
import subprocess
import sys
from pathlib import Path

import pytest

from tests.make_log import LogMaker, match_2027
from windup_robot.report import make_report, went_wrong
from windup_robot.wpilog import Log, NotALog, open_log


def report(maker: LogMaker) -> dict:
    return make_report(Log(bytes(maker.data)))


def test_measures_a_2027_match():
    r = report(match_2027())
    assert r["match"] == {"event": "njfla", "level": "qual", "number": 12, "replay": 1}
    assert r["startedAt"] == 1_804_000_040_000  # the clock was set at 60 s, and the match began at 100 s
    assert (r["enabledSeconds"], r["whole"]) == (160.0, True)
    assert r["battery"]["name"] == "Battery 7"
    assert (r["battery"]["resting"], r["battery"]["min"], r["battery"]["minAt"], r["battery"]["after"]) == (12.7, 6.4, 50.0, 12.1)
    assert (r["battery"]["avgAmps"], r["ampsMeasured"]) == (90.0, False)
    assert r["brownouts"] == [[50.0, 0.5]]
    assert r["motors"] == [{"name": "Intake", "startC": 30.0, "maxC": 70.0, "avgAmps": 20.0, "maxAmps": 20.0, "source": "battery", "count": 1}]


def test_motor_amps_come_from_the_power_hub_when_its_channels_are_known():
    def motors(project: str) -> dict:
        m = LogMaker()
        m.put("RealMetadata/ProjectName", 1.0, project)
        m.put("PowerDistribution/ChannelCurrent", 1.0, [0.0] * 24, "double[]")
        m.put("Drive/Module0/DriveCurrentAmps", 1.0, 80.0)
        m.put("Flywheel/SupplyCurrent", 1.0, 3.0)
        m.put("DriverStation/Enabled", 10.0, True)
        m.put("PowerDistribution/ChannelCurrent", 10.0, [float(i) for i in range(24)], "double[]")
        m.put("DriverStation/Enabled", 20.0, False)
        m.put("Timestamp", 30.0, 30)
        return {x["name"]: (x["avgAmps"], x["source"], x["count"]) for x in report(m)["motors"]}

    # The four flywheel motors are on channels 0, 1, 6 and 7.
    assert motors("Skip-5.16-Perry") == {"Drive/Module0/Drive": (18.0, "hub", 1), "Flywheel": (14.0, "hub", 4)}
    # On another robot the channels aren't known, so it says which current it is.
    assert motors("Other") == {"Drive/Module0/Drive": (80.0, "motor", 1), "Flywheel": (3.0, "battery", 1)}


def test_a_log_that_was_never_enabled():
    m = LogMaker()
    m.put("DriverStation/Enabled", 1.0, False)
    m.put("SystemStats/BatteryVoltage", 1.0, 12.5)
    m.put("Timestamp", 60.0, 60)
    r = report(m)
    assert (r["enabledSeconds"], r["match"], r["battery"]["min"], r["voltsChart"]) == (0, None, None, [])


def from_file(tmp_path: Path, name: str, raw: bytes) -> dict:
    """The whole report, as the pit server asks for it."""
    f = tmp_path / name
    f.write_bytes(raw)
    done = subprocess.run([sys.executable, "-m", "windup_robot.report", str(f)], capture_output=True, encoding="utf-8")
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def test_logcheck_says_what_went_wrong_in_a_2027_log(tmp_path: Path):
    check = from_file(tmp_path, "a.wpilogxz", lzma.compress(bytes(match_2027().data)))["check"]
    found = {f["title"]: f for f in check["findings"] if f["level"] != "info"}
    assert set(found) == {"1 brownout", "Intake disconnected once", "CAN bus s0 had 23 errors", "Intake motor got hot: 70 °C", "Alert: Intake is Disconnected!"}
    # Counted from the start of the match, and in the log's own time.
    assert (found["Intake disconnected once"]["at"], found["Intake disconnected once"]["logAt"]) == (60.0, 160.0)
    assert (found["1 brownout"]["level"], found["1 brownout"]["at"]) == ("warn", 50.0)
    assert "Emergency stop" in {n["check"] for n in check["notChecked"]}
    assert not [n for n in check["notChecked"] if "bug" in n["why"]]


def test_power_lost_while_enabled(tmp_path: Path):
    m = LogMaker()
    m.put("DriverStation/Enabled", 50.0, True)
    m.put("SystemStats/BatteryVoltage", 50.0, 12.0)
    m.put("Timestamp", 80.0, 80)
    found = from_file(tmp_path, "a.wpilog", bytes(m.data))["check"]["findings"]
    assert found[0]["title"] == "The log ends while the robot was enabled"


def test_a_checker_that_fails_is_not_a_pass(tmp_path: Path):
    check = went_wrong(tmp_path / "gone.wpilog", 0.0)
    assert check["passed"] == [] and check["notChecked"][0]["check"] == "Everything"


def test_not_a_number_is_left_out():
    m = match_2027()
    m.put("SystemStats/BatteryVoltage", 170.0, float("nan"))
    m.put("Intake/SupplyCurrent", 170.0, float("inf"))
    json.dumps(report(m), allow_nan=False)


@pytest.mark.parametrize("ending", [".wpilog", ".wpilogxz", ".wpilog.gz"])
def test_reads_every_kind_and_files_cut_short(tmp_path: Path, ending: str):
    raw = bytes(match_2027().data)
    packed = {".wpilog": raw, ".wpilogxz": lzma.compress(raw), ".wpilog.gz": gzip.compress(raw)}[ending]
    whole, cut = tmp_path / f"a{ending}", tmp_path / f"b{ending}"
    whole.write_bytes(packed)
    cut.write_bytes(packed[: len(packed) * 9 // 10])
    assert make_report(open_log(whole))["whole"] is True
    r = make_report(open_log(cut)) if ending == ".wpilog" else None
    if r:
        assert r["whole"] is False and r["match"]["number"] == 12
    # Small packed files hold everything in one block, so only check that it fails cleanly.
    elif ending != ".wpilog":
        try:
            assert make_report(open_log(cut))["whole"] is False
        except NotALog:
            pass


def test_damaged_files_say_so(tmp_path: Path):
    bad = tmp_path / "bad.wpilog"
    bad.write_bytes(b"not a log at all")
    with pytest.raises(NotALog):
        open_log(bad)
    done = subprocess.run([sys.executable, "-m", "windup_robot.report", str(bad)], capture_output=True, text=True)
    assert done.returncode == 1 and done.stderr.strip() == "This isn't a robot log"


def test_random_bytes_never_hang():
    data = bytes(match_2027().data)
    for i in range(24, len(data), 97):
        make_report(Log(data[:i] + bytes([data[i] ^ 0xFF]) + data[i + 1 :]))


def test_unpack_gives_the_log_back(tmp_path: Path):
    raw = bytes(match_2027().data)
    f = tmp_path / "a.wpilogxz"
    f.write_bytes(lzma.compress(raw))
    assert subprocess.run([sys.executable, "-m", "windup_robot.unpack", str(f)], capture_output=True).stdout == raw
