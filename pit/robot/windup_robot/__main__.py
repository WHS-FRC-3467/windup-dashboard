"""Robot link: reads the robot and tells the pit server what it sees, twice a second."""

from __future__ import annotations

import argparse
import json
import signal
import threading
import urllib.error
import urllib.request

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
    args = parser.parse_args()

    done = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: done.set())

    host, reader, reachable = args.robot, None, None
    while not done.is_set():
        try:
            if reader is None:
                host = host or _call(f"{args.server}/api/state")["robotHost"]
                reader = RobotReader(NT4Client(args.code_port), NT4Client(args.system_port))
                reader.start(host)
                print(f"Looking for the robot at {host}", flush=True)
            _call(f"{args.server}/api/robot", reader.read())
            ok = True
        except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
            ok = False
            if reachable is not False:
                print(f"Can't reach the pit server at {args.server}: {e}", flush=True)
        if ok and reachable is not True:
            print("Sending to the pit server", flush=True)
        reachable = ok
        done.wait(0.5)
    if reader:
        reader.stop()


if __name__ == "__main__":
    main()
