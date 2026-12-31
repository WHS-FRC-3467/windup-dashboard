"""Copies AdvantageKit logs and the battery history off the robot. It never changes or deletes anything there.

Rules, following HOTWire's (Team 67):

1. Nothing is copied unless the robot says it is disabled and off the field. That is checked again for every
   piece of a file, so a copy stops as soon as the robot is enabled.
2. A log that changed in the last 30 seconds, by the robot's own clock, is still being written and is left alone.
3. A copy is `<name>.part` until it matches the original, so a half-finished file never looks finished.
"""

from __future__ import annotations

import hashlib
import os
import posixpath
import re
import shlex
import socket
import stat
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Protocol

import paramiko

LOG_DIRS = ["/U/logs", "/u/logs", "/home/systemcore/logs"]
HISTORY = "/home/systemcore/battery-history.csv"
EXTENSIONS = (".wpilog", ".wpilogxz")
IN_USE_SECONDS = 30
CHUNK = 256 * 1024
CHECK_EVERY = 20.0

# akit_27-03-05_14-02-11_njfla_q12.wpilogxz, as AdvantageKit names them
_NAME = re.compile(r"^akit_(\d\d)-(\d\d)-(\d\d)_\d\d-\d\d-\d\d(?:_([a-z0-9]+)_([pqe]\d+))?\.")


@dataclass(frozen=True)
class RobotFile:
    path: str
    size: int
    modified: float

    @property
    def name(self) -> str:
        return posixpath.basename(self.path)


class Stopped(Exception):
    """The robot was enabled, went on the field or was unplugged partway through."""


class Robot(Protocol):
    def files(self, folder: str) -> list[RobotFile]: ...
    def now(self) -> float: ...
    def sha256(self, path: str) -> str | None: ...
    def open(self, path: str): ...
    def close(self) -> None: ...


class SshRobot:
    def __init__(self, host: str, user: str, password: str, port: int = 22):
        self._ssh = paramiko.SSHClient()
        # The cable goes straight to our own robot, and its key changes whenever SystemCore is reimaged.
        self._ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        self._ssh.connect(
            host, port=port, username=user, password=password, timeout=4, banner_timeout=6, auth_timeout=6,
            look_for_keys=False, allow_agent=False,
        )  # fmt: skip
        # Send each request right away. Otherwise they wait to be batched, and copies run about ten times slower.
        self._ssh.get_transport().sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._sftp = self._ssh.open_sftp()
        self._sftp.get_channel().settimeout(10)

    def files(self, folder):
        try:
            entries = self._sftp.listdir_attr(folder)
        except OSError:
            return []
        return [
            RobotFile(posixpath.join(folder, e.filename), int(e.st_size or 0), float(e.st_mtime or 0))
            for e in entries
            if stat.S_ISREG(e.st_mode or 0)
        ]

    def _run(self, command: str, timeout: float) -> str:
        _, out, _ = self._ssh.exec_command(command, timeout=timeout)
        return out.read().decode("utf-8", "replace").strip()

    def now(self):
        return float(self._run("date +%s", 10))

    def sha256(self, path):
        words = self._run(f"sha256sum -- {shlex.quote(path)}", 120).split()
        return words[0].lower() if words and re.fullmatch(r"[0-9a-fA-F]{64}", words[0]) else None

    def open(self, path):
        f = self._sftp.open(path, "rb")
        # Asking for a whole large log at once stalls SystemCore; HOTWire found 64 pieces works.
        f.prefetch(f.stat().st_size, max_concurrent_requests=64)
        return f

    def close(self):
        self._ssh.close()


def subfolder(name: str) -> str:
    """Match logs go in a folder for the event, others in one for the day."""
    m = _NAME.match(name)
    if not m:
        return "other"
    return m[4] if m[4] else f"20{m[1]}-{m[2]}-{m[3]}"


def friendly(name: str) -> str:
    m = _NAME.match(name)
    if not m or not m[4]:
        return name
    level = {"p": "Practice", "q": "Qual", "e": "Playoff"}[m[5][0]]
    return f"{m[4].upper()} {level} {m[5][1:]}"


def to_copy(robot: Robot, folder: Path) -> list[RobotFile]:
    """Finished logs that aren't on this computer yet, newest first."""
    now = robot.now()
    seen: set[tuple[str, int]] = set()
    wanted = []
    for f in (f for d in LOG_DIRS for f in robot.files(d)):
        # /U and /u can be the same USB stick.
        if not f.name.endswith(EXTENSIONS) or not f.size or (f.name, f.size) in seen:
            continue
        seen.add((f.name, f.size))
        if now - f.modified < IN_USE_SECONDS:
            continue
        local = folder / subfolder(f.name) / f.name
        if not (local.exists() and local.stat().st_size == f.size):
            wanted.append(f)
    return sorted(wanted, key=lambda f: f.modified, reverse=True)


def copy(robot: Robot, f: RobotFile, folder: Path, allowed: Callable[[], bool], progress: Callable[[float], None]) -> bool:
    """Copies one log. Returns False if the copy didn't match. Raises Stopped if the robot stopped allowing it."""
    local = folder / subfolder(f.name) / f.name
    part = local.with_name(local.name + ".part")
    local.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    done = 0
    try:
        with robot.open(f.path) as src, part.open("wb") as dst:
            while True:
                if not allowed():
                    raise Stopped
                piece = src.read(CHUNK)
                if not piece:
                    break
                dst.write(piece)
                digest.update(piece)
                done += len(piece)
                progress(min(100.0, 100 * done / f.size))
            dst.flush()
            os.fsync(dst.fileno())
        if not allowed():
            raise Stopped
        if done != f.size or robot.sha256(f.path) != digest.hexdigest():
            return False
        os.replace(part, local)
        os.utime(local, (f.modified, f.modified))
        return True
    finally:
        part.unlink(missing_ok=True)


def newest_here(folder: Path) -> str | None:
    logs = [p for p in folder.glob("*/*") if p.name.endswith(EXTENSIONS)] if folder.exists() else []
    return friendly(max(logs, key=lambda p: p.stat().st_mtime).name) if logs else None


class LogCopier:
    """Looks for new logs every 20 seconds, whenever `allowed` says the robot may be read."""

    def __init__(self, connect: Callable[[], Robot], folder: Path, allowed: Callable[[], bool], send_history: Callable[[str], None]):
        self._connect = connect
        self._folder = folder
        self._allowed = allowed
        self._send_history = send_history
        self._history = ""
        self._lock = threading.Lock()
        self._status = self._make("waiting", "Copied when the robot is plugged in and disabled")
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="logs", daemon=True)

    def _make(self, phase: str, detail: str, left: int = 0, percent: float | None = None) -> dict:
        return {"phase": phase, "detail": detail, "left": left, "percent": percent, "latest": newest_here(self._folder)}

    def _set(self, *args, **kwargs) -> None:
        status = self._make(*args, **kwargs)
        with self._lock:
            self._status = status

    def _progress(self, percent: float) -> None:
        with self._lock:
            self._status = {**self._status, "percent": percent}

    def status(self) -> dict:
        with self._lock:
            return dict(self._status)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout=5)

    def _run(self) -> None:
        while not self._stop.is_set():
            wait = 1.0
            if self._ok():
                try:
                    self.once()
                    wait = CHECK_EVERY
                except Stopped:
                    self._set("waiting", "Paused: finishes when the robot is plugged in and disabled")
                except paramiko.AuthenticationException:
                    self._set("error", "The robot refused the login. Check robotPassword in config.json")
                    wait = CHECK_EVERY
                except Exception as e:  # network trouble of any kind: say so and try again
                    # Losing the robot partway is normal; only report trouble while it is still there.
                    if self._ok():
                        self._set("error", f"Couldn't copy logs: {str(e) or type(e).__name__}"[:200])
                        print(f"Couldn't copy logs: {e!r}", flush=True)
                    else:
                        self._set("waiting", "Paused: finishes when the robot is plugged in and disabled")
                    wait = 5.0
            self._stop.wait(wait)

    def _ok(self) -> bool:
        return not self._stop.is_set() and self._allowed()

    def once(self) -> None:
        """One round: battery history first because it is small, then logs, newest first."""
        robot = self._connect()
        try:
            self._copy_history(robot)
            files = to_copy(robot, self._folder)
            failed = []
            for i, f in enumerate(files):
                self._set("copying", friendly(f.name), left=len(files) - i, percent=0.0)
                if not copy(robot, f, self._folder, self._ok, self._progress):
                    failed.append(friendly(f.name))
            if failed:
                self._set("error", f"{failed[0]} didn't copy correctly. Trying again")
            else:
                latest = newest_here(self._folder)
                self._set("done", f"Latest: {latest}" if latest else "No finished logs on the robot")
        finally:
            robot.close()

    def _copy_history(self, robot: Robot) -> None:
        if not self._ok():
            raise Stopped
        if not any(f.path == HISTORY for f in robot.files(posixpath.dirname(HISTORY))):
            return
        with robot.open(HISTORY) as src:
            text = src.read().decode("iso-8859-1")
        if text != self._history:
            self._send_history(text)
            self._history = text
