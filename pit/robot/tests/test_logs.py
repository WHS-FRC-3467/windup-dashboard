import hashlib
import io
from pathlib import Path

import pytest

from windup_robot.logs import HISTORY, LogCopier, RobotFile, Stopped, copy, friendly, subfolder, to_copy

NOW = 1_800_000_000.0
Q12 = "akit_27-03-05_14-02-11_njfla_q12.wpilogxz"


class FakeRobot:
    def __init__(self, files: dict[str, tuple[bytes, float]]):
        self.disk = files
        self.opened: list[str] = []
        self.closed = False
        self.bad_hash = False

    def files(self, folder):
        return [RobotFile(p, len(d), t) for p, (d, t) in self.disk.items() if p.rsplit("/", 1)[0] == folder]

    def now(self):
        return NOW

    def sha256(self, path):
        return None if self.bad_hash else hashlib.sha256(self.disk[path][0]).hexdigest()

    def open(self, path):
        self.opened.append(path)
        return io.BytesIO(self.disk[path][0])

    def close(self):
        self.closed = True


def make(robot, folder, allowed=lambda: True):
    sent = []
    return LogCopier(lambda: robot, folder, allowed, sent.append), sent


def test_copies_finished_logs_once(tmp_path: Path):
    robot = FakeRobot({
        f"/U/logs/{Q12}": (b"match" * 100_000, NOW - 600),
        f"/u/logs/{Q12}": (b"match" * 100_000, NOW - 600),  # the same stick under its other name
        "/home/systemcore/logs/akit_27-03-05_13-00-00.wpilog": (b"pit", NOW - 4000),
        "/U/logs/akit_1a2b3c.wpilogxz": (b"still writing", NOW - 5),
        "/U/logs/notes.txt": (b"no", NOW - 600),
        HISTORY: (b"Time,Event\n", NOW - 5),
    })  # fmt: skip
    copier, history = make(robot, tmp_path)
    copier.once()
    assert (tmp_path / "njfla" / Q12).read_bytes() == b"match" * 100_000
    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*.*")) == [
        "2027-03-05/akit_27-03-05_13-00-00.wpilog", f"njfla/{Q12}",
    ]  # fmt: skip
    assert robot.opened == [HISTORY, f"/U/logs/{Q12}", "/home/systemcore/logs/akit_27-03-05_13-00-00.wpilog"]
    assert copier.status()["phase"] == "done" and copier.status()["latest"] == "NJFLA Qual 12"
    assert history == ["Time,Event\n"] and robot.closed
    robot.opened.clear()
    copier.once()
    assert robot.opened == [HISTORY] and len(history) == 1  # nothing new to copy or send


def test_a_bad_copy_is_thrown_away_and_retried(tmp_path: Path):
    robot = FakeRobot({f"/U/logs/{Q12}": (b"data", NOW - 600)})
    robot.bad_hash = True
    copier, _ = make(robot, tmp_path)
    copier.once()
    assert copier.status()["phase"] == "error" and not list(tmp_path.rglob("*.*"))
    robot.bad_hash = False
    copier.once()
    assert copier.status()["phase"] == "done"


def test_stops_as_soon_as_the_robot_is_enabled(tmp_path: Path):
    f = RobotFile(f"/U/logs/{Q12}", 3_000_000, NOW - 600)
    robot = FakeRobot({f.path: (b"x" * f.size, f.modified)})
    answers = iter([True, True, False])
    with pytest.raises(Stopped):
        copy(robot, f, tmp_path, lambda: next(answers), lambda _: None)
    assert not list(tmp_path.rglob("*.*"))
    copier, history = make(robot, tmp_path, allowed=lambda: False)
    with pytest.raises(Stopped):
        copier.once()
    assert history == [] and robot.closed


def test_a_log_that_grew_is_copied_again(tmp_path: Path):
    robot = FakeRobot({f"/U/logs/{Q12}": (b"short", NOW - 600)})
    make(robot, tmp_path)[0].once()
    robot.disk[f"/U/logs/{Q12}"] = (b"longer than before", NOW - 100)
    assert len(to_copy(robot, tmp_path)) == 1


def test_never_changes_the_robot():
    source = Path(__file__).parents[1].joinpath("windup_robot/logs.py").read_text()
    for word in (".remove(", ".rmdir(", ".rename(", ".posix_rename(", ".put(", ".putfo(", ".truncate(", " rm ", " mv "):
        assert word not in source
    assert source.count('_sftp.open(path, "rb")') == source.count("_sftp.open(path") == 1


def test_names():
    assert (subfolder(Q12), friendly(Q12)) == ("njfla", "NJFLA Qual 12")
    assert subfolder("akit_1a2b.wpilog") == "other"
    assert friendly("akit_27-03-05_13-00-00.wpilog") == "akit_27-03-05_13-00-00.wpilog"
