"""Writes a robot log to standard output unpacked, for the log viewer, which can't open .wpilogxz itself.

    python -m windup_robot.unpack <log>
"""

import sys
from pathlib import Path

from .wpilog import load

if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(load(Path(sys.argv[1]))[0])
    except BrokenPipeError:  # the replay was closed
        sys.stderr.close()
