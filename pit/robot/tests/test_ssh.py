import os
import time

import paramiko
import pytest

from tests.fake_ssh import FakeSsh
from windup_robot.logs import LogCopier, SshRobot

LOG = "akit_27-03-05_14-02-11_njfla_q12.wpilogxz"


def test_copies_over_real_ssh(tmp_path):
    robot, here = tmp_path / "robot", tmp_path / "here"
    logs = robot / "U/logs"
    logs.mkdir(parents=True)
    (robot / "home/systemcore").mkdir(parents=True)
    (robot / "home/systemcore/battery-history.csv").write_bytes(b"Time,Event\n")
    data = os.urandom(3_000_000)
    (logs / LOG).write_bytes(data)
    os.utime(logs / LOG, (time.time() - 600,) * 2)
    (logs / "akit_ff00.wpilogxz").write_bytes(b"being written")
    before = {p: (p.stat().st_mtime, p.stat().st_size) for p in robot.rglob("*")}

    ssh = FakeSsh(robot)
    history = []
    copier = LogCopier(lambda: SshRobot("127.0.0.1", "systemcore", "systemcore", ssh.port), here, lambda: True, history.append)
    copier.once()
    assert (here / "njfla" / LOG).read_bytes() == data
    assert len(list(here.rglob("*.*"))) == 1 and history == ["Time,Event\n"]
    assert ssh.writes == [] and {c.split()[0] for c in ssh.commands} == {"date", "sha256sum"}
    assert {p: (p.stat().st_mtime, p.stat().st_size) for p in robot.rglob("*")} == before

    ssh.password = "changed"
    with pytest.raises(paramiko.AuthenticationException):
        copier.once()
    ssh.stop()
