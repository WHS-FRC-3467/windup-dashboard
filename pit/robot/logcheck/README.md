# logcheck

Finds common problems in AdvantageKit logs, for people and for Claude. Python 3.10+ and numpy, nothing else.

    python logcheck.py check match.wpilog
    python logcheck.py trend logs/ --csv season.csv

`check` prints what to fix, what to look at, what is fine and what it could not check. Each finding has the match time, the log time for AdvantageScope and the signals to open. It takes about 2 seconds per match.

## This copy

This is the team's logcheck skill for Claude, copied here so the pit computer can run it without internet. `windup_robot/report.py` runs
`check --json` on every log for the Logs screen. The Python files are the same in both places, so change both together, and raise
`VERSION` in `server/logReports.ts` so old logs are checked again.

## What it checks

| Part | Looks for |
|---|---|
| Power | Brownouts and what drew the current, low battery, roboRIO outputs overloaded |
| Wiring | Motors, encoders, gyro and cameras that disconnect or freeze, and whether they went together. CAN errors |
| Communication | Driver station, radio, controllers, emergency stop |
| Code | Slow loops, pauses, exceptions, alerts |
| Mechanisms | Hot motors, stalled rollers, blocked wheels, swerve modules that point wrong or run slow |
| Auto | Stopped early, not selected, wrong start, stuck, far off its path |
| Odometry | Wheel motion thrown out, slip or wrong wheel size, stuck robot, tilt, gyro drift |
| Cameras | Frame rate, tags missed (covered, blocked, too dark or blurred), late timestamps, wrong angles, impossible heights |
| Position | How far the estimate is from near tags |

Limits are in the code next to each check, in `basic.py` and `localization.py`. They were set with 94 logs from two robots (2025 and 2026).

## What it can't do

- It can't know where the robot really was. Errors that all cameras share stay hidden.
- To know which tags a camera should see, it needs the camera positions in `MOUNTS`, in `localization.py`. Change them when a camera moves.
- A side camera that is covered for under a minute is often missed, because it rarely has a tag in front of it. Blur from driving is found in fewer than half of matches.
- It knows this team's signal names. Another team's code needs small changes, mostly in `localization.py`.
- Swerve motor temperatures aren't in the logs. Swerve battery current is estimated from motor current.
- The 2025 robot rarely saw two near tags at once, so most of the camera checks can't run on its logs.

## Changing it

A check is a function that takes a match and returns findings, with its name as the docstring. Add it to `CHECKS` at the end of the file. Raise `CannotCheck` if the log lacks what it needs, so that missing data never looks like a pass.

`python -m pytest logcheck` in `pit/robot` simulates a robot with known faults, and checks that exactly those are found.
