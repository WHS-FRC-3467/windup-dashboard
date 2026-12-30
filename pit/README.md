# Windup Pit

The pit half of Windup Dashboard. It runs on the pit Mac mini, shows on the TV and reads the robot
over Ethernet. Working now: the Setup screen (phase 0) and the Match screen (phase 1).

**The Match screen has no live data yet.** It needs the Nexus and Blue Alliance connections, which need API
keys. Until then, try it with the demo event below. Crew, Robot, Logs and Gear are placeholders.

It never controls the robot. It only reads, and it stops reading when the robot is on the field.

## Set up the Mac mini

**1. Install the tools:** [Node.js](https://nodejs.org) 24, [Python](https://www.python.org) 3.10 or newer,
and Google Chrome.

**2. Connect the robot.** Join the Mac mini, Driver Station laptop and robot radio with an Ethernet
switch. On the Mac, open System Settings → Network → Ethernet → Details → TCP/IP:

| Setting | Value |
|---|---|
| Configure IPv4 | Manually |
| IP address | 10.34.67.15 |
| Subnet mask | 255.255.255.0 |
| Router | leave blank |

A blank Router keeps internet traffic off the robot's network. Make sure nothing else on the robot
uses 10.34.67.15.

**3. Connect the internet.** Plug the cellular receiver in by USB or a second Ethernet adapter, with its
own Wi-Fi turned off. FRC event rules don't allow team Wi-Fi networks, and hotspots count.

**4. Install Windup Pit:**

```bash
cd windup-dashboard/pit
npm ci
npm run mac:install
```

The TV page opens in Chrome, full screen. Press Cmd+Q to leave it.

**5. Restart the Mac and check that everything comes back.** Turn on automatic login first (System Settings →
Users & Groups). If macOS asks to let a program find devices on your local network, allow it. If the
robot works from Terminal but not after a restart, check System Settings → Privacy & Security → Local Network.

## Run the phase 0 test

1. Plug in the robot, turn it on and connect the Driver Station.
2. On the Setup screen, paste a stream link and check that it plays.
3. In Terminal, run `npm run network-test` from this folder. It takes 10 minutes; `-- 2` makes it 2.

Phase 0 is done when the test says PASSED on the real Mac mini, robot and cellular receiver. The report is
saved with the settings.

The battery name needs the `BatteryReader` code on the robot. Without it, the battery check says the tag
wasn't read, but the network test can still pass.

## Keys

| Key | Does |
|---|---|
| 1 to 5 | Match, Crew, Robot, Logs, Gear |
| 0 | Setup |
| V | Video on or off. From another Match view, goes back to the video |
| B, R, S, M | On the Match screen: bracket, rankings, schedule, pit map. The same key again goes back |

On the pit map, type a team number to find its pit, then press Enter or Esc to use the keys again.

## Commands

| Command | Does |
|---|---|
| `npm run mac:status` | Shows what is running and where the logs are |
| `npm run mac:install` | Installs, or updates after a `git pull` (run `npm ci` first) |
| `npm run mac:uninstall` | Stops everything and removes it from login |

Settings and logs are in `~/Library/Application Support/Windup Pit`. To use another robot address or
team, edit `config.json` there (`robotHost`, `team`) and run `npm run mac:install` again.

## Demo event

`npm run demo` runs a made-up event on the Match screen, 20 times faster than real life. A yellow DEMO label stays on
the screen, and nothing is saved. Stop the installed copy first (`npm run mac:uninstall`), because both use the same port.

```bash
npm ci && npm run build
npm run demo                                   # from the first qualification match
npm run demo -- --from playoffs --speed 60     # or practice, quals, selection, finals
```

## Try it without a robot

```bash
npm ci && npm run build
python3 -m venv robot/.venv && robot/.venv/bin/pip install -r robot/requirements-dev.txt
npm start                                                        # terminal 1
(cd robot && .venv/bin/python tests/fake_robot.py)               # terminal 2 (--fms, --enabled, --no-code)
(cd robot && .venv/bin/python -m windup_robot --robot 127.0.0.1) # terminal 3
```

Open <http://localhost:3467>. Before a pull request, run `npm run typecheck`, `npm test`, `npm run build` and,
in `robot/`, `.venv/bin/python -m pytest`.

## Layout

| Path | What it is |
|---|---|
| `server/` | Pit server (Hono). Only this computer can reach it |
| `shared/` | Data formats and status rules used by the server, the TV and the tests |
| `web/` | TV screens (React), using the dashboard's theme |
| `shared/event.ts` | One event in our own shape, plus the match, countdown and bracket rules |
| `server/db.ts` | Local storage (SQLite, `pit.db` in the settings folder). Keeps the last event data for a day |
| `robot/` | Robot link (Python). Reads NetworkTables ports 5810 (robot code) and 6810 (SystemCore) |
| `scripts/` | Mac installer and network test |

## Credits

`robot/windup_robot/nt4.py`, the control word layouts and the SystemCore topic names come from
[HOTWire](https://github.com/HOTprogramming/HOTWire) by FRC Team 67, under the MIT license
([robot/LICENSE-HOTWire](robot/LICENSE-HOTWire)).

## Adding the Nexus and Blue Alliance connections

Each one should turn its data into `EventData` (`shared/event.ts`), then call `store.setEvent(event)` and
`db.saveEvent(event)`, and set `store.eventSource = "live"`. Nothing else needs to change. Things to know about Nexus,
recorded by [PitFUSION](https://github.com/mpking828/PitFUSION/blob/main/CLAUDE.md) at real events:

- Played matches stay "On field" forever. Only the last one is really there; mark the others `done`.
- A queue estimate that has passed is replaced with the current time. Send `queueAt` only when it is a real estimate.
- Team order within an alliance isn't reliable, so don't show driver stations from it.
- Teams can be missing from playoff matches until they are decided.
