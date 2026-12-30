"""Robot link: reads the robot, tells the pit server what it sees twice a second, and copies its logs."""

from __future__ import annotations

import argparse
import json
import signal
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from .logs import LogCopier, SshRobot
from .nt4 import NT4Client
from .reader import CODE_PORT, SYSTEM_PORT, RobotReader

# Ignore any proxy settings: the pit server is always on this computer.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _call(url: str, body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with _opener.open(request, timeout=2) as response:
        return json.load(response)


def main() -> None:
    parser = argparse.ArgumentParser(prog="windup_robot", description=__doc__)
    parser.add_argument("--server", default="http://127.0.0.1:3467", help="the pit server")
    parser.add_argument("--robot", help="robot address (default: ask the pit server)")
    parser.add_argument("--code-port", type=int, default=CODE_PORT)
    parser.add_argument("--system-port", type=int, default=SYSTEM_PORT)
    parser.add_argument("--ssh-port", type=int, default=22)
    parser.add_argument("--no-logs", action="store_true", help="don't copy logs")
    args = parser.parse_args()

    done = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: done.set())

    host, reader, copier, reachable = args.robot, None, None, None
    latest: tuple[float, dict] = (0.0, {})
    logs_sent = None

    def may_copy() -> bool:
        """Only with a fresh report that says the robot is disabled and off the field."""
        at, report = latest
        return time.monotonic() - at < 2 and report.get("enabled") is False and report.get("fmsAttached") is False

    while not done.is_set():
        try:
            if reader is None:
                settings = _call(f"{args.server}/api/robot/settings")
                host = host or settings["host"]
                reader = RobotReader(NT4Client(args.code_port), NT4Client(args.system_port))
                reader.start(host)
                print(f"Looking for the robot at {host}", flush=True)
                if not args.no_logs:
                    copier = LogCopier(
                        lambda: SshRobot(host, settings["user"], settings["password"], args.ssh_port),
                        Path(settings["logFolder"]),
                        may_copy,
                        lambda csv: _call(f"{args.server}/api/robot/battery-history", {"csv": csv}),
                    )
                    copier.start()
            # Read even if the server is away, so copying stops the moment the robot is enabled.
            report = reader.read()
            latest = (time.monotonic(), report)
            _call(f"{args.server}/api/robot", report)
            if copier and (logs := copier.status()) != logs_sent:
                _call(f"{args.server}/api/robot/logs", logs)
                logs_sent = logs
            ok = True
        except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
            ok, logs_sent = False, None
            if reachable is not False:
                print(f"Can't reach the pit server at {args.server}: {e}", flush=True)
        if ok and reachable is not True:
            print("Sending to the pit server", flush=True)
        reachable = ok
        done.wait(0.5)
    if copier:
        copier.stop()
    if reader:
        reader.stop()


if __name__ == "__main__":
    main()
