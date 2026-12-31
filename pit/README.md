# Windup Pit

The pit half of Windup Dashboard. It runs on the pit computer, Windows or Mac, shows on the TV and reads the robot
over Ethernet. Working now: Setup (phase 0), Match (phase 1), Crew and Gear (phase 2), Robot (phase 3), the
pit test (phase 4), match reports and replay (phase 5), the 3D
model (phase 6), and shifts and call to pit through Windup Dashboard.

**The live match data has only been tested against a stand-in** written from Nexus's and The Blue
Alliance's documentation, not the real services.

It never controls the robot. It only reads, and it stops reading when the robot is on the field. The pit test is run by robot
code, from the Driver Station.

## Set up the pit computer

**1. Install the tools:** [Node.js](https://nodejs.org) 24, [Python](https://www.python.org) 3.10 or newer,
and Google Chrome.

**2. Connect the robot.** Join the pit computer, Driver Station laptop and robot radio with an Ethernet
switch. Give the pit computer's Ethernet a fixed address. On Windows, that is Settings → Network & internet → Ethernet → IP assignment →
Edit → Manual → IPv4. On a Mac, System Settings → Network → Ethernet → Details → TCP/IP:

| Setting | Value |
|---|---|
| IP address | 10.34.67.15 |
| Subnet mask | 255.255.255.0 |
| Router (Gateway on Windows) | leave blank |

Leaving it blank keeps internet traffic off the robot's network. Make sure nothing else on the robot
uses 10.34.67.15.

**3. Connect the internet.** Plug the cellular receiver in by USB or a second Ethernet adapter, with its
own Wi-Fi turned off. FRC event rules don't allow team Wi-Fi networks, and hotspots count.

**4. Install Windup Pit.** In PowerShell on Windows, or Terminal on a Mac, from the `windup-dashboard/pit` folder:

```bash
npm ci
npm run build
```

| Windows | Mac |
|---|---|
| `python -m venv robot\.venv` | `python3 -m venv robot/.venv` |
| `robot\.venv\Scripts\python -m pip install -r robot\requirements.txt` | `robot/.venv/bin/pip install -r robot/requirements.txt` |

Then run `npm run viewer` once for replays and the 3D model. It needs internet.

**Start it** with `npm run pit`. That runs the pit server and the robot link together until you press Ctrl+C. Open
<http://localhost:3467> in Chrome or Edge and make it full screen (F11 on Windows, Ctrl+Cmd+F on a Mac). Starting it at login is step 7.

**5. Connect it to Windup Dashboard** for shifts and call to pit. An admin opens Windup Pit → Checklist and pit computer there and makes
a key. Press 0 on the TV and paste it into **Dashboard key**. Everything else works without this step.

**6. Add the event data keys.** Get one from [frc.nexus/api](https://frc.nexus/api) and one from
[thebluealliance.com/account](https://www.thebluealliance.com/account). Press 0 on the TV and paste each into its box. The event is picked by
date, and its stream is found by itself. Type an event code, like `2027njfla`, only to use a different one.

**7. Start it at login,** then restart the computer and check that everything comes back.

*Windows:*

1. Press Win+R, type `shell:startup` and press Enter. In that folder, choose New → Shortcut.
2. For the location, type this with your own folder: `cmd /k "cd /d C:\windup-dashboard\pit && npm run pit"`. Name it Windup Pit.
3. Make a second shortcut there to `http://localhost:3467`. If the page opens before the server is ready, refresh it.
4. In Settings → System → Power, set the screen and sleep to Never while plugged in.

*Mac:* run `npm run mac:install`. It starts everything at login, opens the TV page full screen (Cmd+Q leaves it) and keeps the Mac
awake. Turn on automatic login in System Settings → Users & Groups. If macOS asks to let a program find devices on your local network,
allow it. If the robot works from Terminal but not after a restart, check System Settings → Privacy & Security → Local Network.

## Run the phase 0 test

1. Plug in the robot, turn it on and connect the Driver Station.
2. On the Setup screen, paste a stream link and check that it plays.
3. In Terminal, run `npm run network-test` from this folder. It takes 10 minutes; `-- 2` makes it 2.

Phase 0 is done when the test says PASSED on the real pit computer, robot and cellular receiver. The report is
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
| T | On the Robot screen: pit test steps or the device list |
| R, Up, Down | On the Logs screen: replay the match, or choose another |
| M | On the Logs screen: the 3D model or the reports |
| Arrows, +, -, F | On the 3D model: turn, zoom, back to the whole robot |
| N, H, A, Esc | On the 3D model: type a note, hide the part, show all parts, let go of the part |
| C | On the Crew screen: find someone to call |
| Up, Down, Space | On Crew and Gear: move through a list and press the button |

On the pit map, type a team number to find its pit, then press Enter or Esc to use the keys again.

## Commands

| Command | Does |
|---|---|
| `npm run pit` | Runs the pit server and the robot link. Ctrl+C stops both |
| `npm run mac:install` | Mac only: starts it at login. Run it again after a `git pull` (`npm ci` first) |
| `npm run mac:status` | Mac only: shows what is running and where the logs are |
| `npm run viewer` | Gets the latest log viewer and robot model from the team's log-viewer repo. Needs internet |
| `npm run mac:uninstall` | Mac only: stops everything and removes it from login |

To update on Windows, stop it, then run `git pull`, `npm ci`, `npm run build` and `npm run pit`.

Settings and robot logs are in `.windup-pit` in your user folder on Windows, and in `~/Library/Application Support/Windup Pit` on a Mac. To use another robot address or
team, edit `config.json` there (`robotHost`, `team`) and start it again.

## Crew screen

**Checklist.** Every match starts with a blank list, and the old one stays in the records. With no match coming up it
says "Practice"; use **Start over** for a new one. **Edit list** changes the items for every match. Once an admin saves a list in
Windup Dashboard, it is changed there instead.

**Pit crew** shows once the pit computer is connected to Windup Dashboard: who is on shift now and next, and **Call to pit**, which posts in
Slack and mentions one person. Shifts still show without internet, from the last copy. Calls need internet, and the screen
says if one wasn't sent. More in [docs/PIT_PLAN.md](../docs/PIT_PLAN.md).

**Batteries.** When the robot reads a new battery's tag, that battery is marked in the robot and the old one is marked
"Needs charging". The only thing to press is **On charger**. If the tag reader isn't working, use **In robot**.

- **Use next** picks a charging battery: weak ones last, then the longest on the charger (up to 2 hours), then the one
  that held its voltage best, then the least used.
- A battery counts as weak if it started below 12.3 V last time, or its lowest voltage averaged under 7.5 V over its last
  3 matches. These are our own starting limits, at the top of `shared/crew.ts`. Adjust them to your batteries.
- Matches played while the robot wasn't plugged in come from the robot's own history file, so it doesn't matter if the
  robot was turned off first.

## Robot screen

The top line says **Ready**, or names what to fix. It never says Ready if something couldn't be checked, and it goes gray
when the robot is unplugged or on the field.

| Tile | Red or orange when |
|---|---|
| Robot code | It isn't running |
| Battery | Below 12.3 V while disabled, or the tag wasn't read |
| Devices | A motor, encoder, gyro or camera isn't connected |
| CAN buses | SystemCore's own bus is down, over 80% busy, or has new errors since the robot was plugged in |
| Alerts | Robot code raised one. This is where a follower motor that comes unplugged shows up |
| Storage | Less than 2 GB free on SystemCore |
| Checklist | Not finished |
| Pit test | The last run failed, stopped early or was unusual. A test that was never run doesn't hold back Ready |

The limits are at the top of `shared/ready.ts`. No robot code changes are needed: it reads what W8-Library and AdvantageKit
already publish. CANivore buses, like `Drivetrain`, have no load or error figures, but the devices on them are listed.

**Robot logs** are copied to `robot-logs` in the settings folder, newest first, whenever the robot is plugged in and disabled.
Each copy is compared with the original. Nothing on the robot is changed or deleted, so clear old logs yourself when storage
runs low. AdvantageKit keeps writing one log until robot code restarts, so **a match's log is copied after the next
restart or battery swap.** If you changed SystemCore's password, set `robotPassword` in `config.json`.

## Logs screen

A report is made for every log in `robot-logs`, newest first, a few seconds each. What went wrong comes from **logcheck**, the team's
log checker (the same one Claude uses), in [robot/logcheck](robot/logcheck/README.md). It looks at power, wiring, communication, code,
mechanisms, auto, odometry and cameras. Red is what to fix and yellow is what to look at. Most name the moment to look at, in match time and in the log time to type into the viewer.

**Motor amps** are what the power hub measured on each motor's channels, listed in `robot/windup_robot/power_channels.json` by the robot
code's project name. The 2026 robot's list was worked out by matching three match logs, not read off the wiring, so check it if you can. Add the
2027 robot's when it is wired, and raise `VERSION` in `server/logReports.ts`. Without a list, the table shows what the motors logged, and a * marks the current inside a motor, which is higher
than what it took from the battery.

**Not checked** lists what the log had no data for, so it could still be wrong. logcheck's limits were set with roboRIO logs from 2025
and 2026. It reads SystemCore's brownouts and CAN buses, but no 2027 match log exists yet to test it with, and its swerve and camera checks look for
the 2026 robot's names.

To look closer, in `robot/`: `.venv/bin/python logcheck/logcheck.py show LOG 150 155 BatteryVoltage` (on Windows, `.venv\Scripts\python`).

**Replay** opens the log in the team's log viewer, from this computer, so it needs no internet. The viewer is AdvantageScope Lite.
It shows a welcome message the first time; someone has to read and accept it once. Test versions of it also ask to be updated after a date
(January 9, 2027 for `v27.0.0-alpha-6`); Cancel carries on. To update, change `lite.config.json` in log-viewer, then run
`npm run viewer`.

To look at old logs, copy them into any folder inside `robot-logs`. `.wpilog`, `.wpilogxz` and `.wpilog.gz` all work.

## 3D model

Press M on the Logs screen. Drag to turn, scroll to zoom, and click a part to see its name and assembly, pin a note to it or hide
it to see behind. Clear panels are looked through; hide what is behind to reach one. Notes stay until someone presses **Done**, and
survive a restart. They belong to one robot, so a new robot starts with none.

The model is the newest robot in log-viewer's `assets` folder. **For the 2027 robot,** add a `Robot_<name>_2027` folder there
(`config.json` and `model.glb`, like `Robot_Perry_2026`), then run `npm run viewer`. Replays use it too. Part names come from
CAD, so give parts real names in Onshape: "Part 1" doesn't help anyone. Screws and other fasteners are left out, and shapes are
simplified, so nothing needs to be cleaned up first.

## Pit test

Moves each mechanism slowly in turn and says what passed. It needs the pit test code from W8-Library on the robot.

1. **Put the robot on blocks with the wheels off the ground, and keep hands clear.** The intake extends past the frame.
2. On the Driver Station, choose Utility and enable.
3. Hold both triggers on the driver controller until the TV says it's done, about 25 seconds. **Letting go stops everything**;
   holding again restarts that step. The robot won't run it while connected to the field.

The TV switches to the test by itself, unless someone is typing.

A step fails if a motor or its follower is disconnected, doesn't turn, turns backwards or misses its position. After a run on a
robot you know is good, press **Save as healthy run**. From then on, unusual current, speed and time are flagged too, which
is what finds a rubbing bearing or a belt that came off. Limits are the average of the newest 3 healthy runs. Press **Reset
limits** after rebuilding a mechanism.

How far from normal is too far is at the top of `checkChannel` in `shared/pitTest.ts`. These are our own starting limits, so
expect to adjust them. Each mechanism's steps are in its `pitTestSteps()` in robot code.

## Gear screen

Type the team, what they borrowed and how many, then press Enter. **Need it back** moves an item to the top and shows a count
at the bottom of every screen. **Returned** moves it to the returned list, where **Undo** brings it back.

For things you don't expect back, like raw material or cheap parts, press **Give** instead of Lend, or **Theirs to keep** on
something already lent. The latest 10 returns and gifts are shown, with a count of all gifts.

## Demo event

`npm run demo` runs a made-up event on the Match screen, 20 times faster than real life. A yellow DEMO label stays on
the screen, and nothing is saved. Batteries, borrowed tools and match reports are made up too, and those reports have no log to replay. Stop the real one first, because both use the same port.

```bash
npm ci && npm run build
npm run demo                                   # from the first qualification match
npm run demo -- --from playoffs --speed 60     # or practice, quals, selection, finals
```

## Try it without a robot

```bash
npm ci && npm run build
robot/.venv/bin/pip install -r robot/requirements-dev.txt
npm start                                                        # terminal 1
(cd robot && .venv/bin/python tests/fake_robot.py)               # terminal 2 (--battery "Battery 8", --missing Hood, --pit-test, --fms, --enabled, --no-code)
(cd robot && .venv/bin/python -m windup_robot --robot 127.0.0.1 --no-logs) # terminal 3
```

On Windows, write `.venv\Scripts\python` for `.venv/bin/python`, and run `cd robot` as its own command.

Open <http://localhost:3467>. Before a pull request, run `npm run typecheck`, `npm test`, `npm run build` and,
in `robot/`, `.venv/bin/python -m pytest`.

## Layout

| Path | What it is |
|---|---|
| `server/` | Pit server (Hono). Only this computer can reach it |
| `shared/` | Data formats and status rules used by the server, the TV and the tests |
| `web/` | TV screens (React), using the dashboard's theme |
| `shared/event.ts` | One event in our own shape, plus the match, countdown and bracket rules |
| `server/crew.ts` | Checklist, batteries and borrowed tools. The rules are in `shared/crew.ts` |
| `server/feeds/` | Event data from Nexus and The Blue Alliance |
| `shared/online.ts`, `server/dashboard.ts` | What this computer and Windup Dashboard send each other, and the link that does it |
| `shared/ready.ts` | The readiness rules behind the Robot screen |
| `shared/pitTest.ts`, `server/pitTests.ts` | Pit test grading, and following and saving runs |
| `robot/logcheck/` | The team's log checker: decides what went wrong in a match |
| `robot/windup_robot/report.py`, `shared/logReport.ts`, `server/logReports.ts` | Match reports: charts and motors, plus what logcheck found, one per log |
| `server/replay.ts`, `scripts/viewer-setup.ts` | Serving the team's log viewer, and installing it |
| `shared/model.ts`, `server/modelNotes.ts`, `web/src/robotView.ts`, `scripts/model.ts` | The 3D model: notes, drawing it, and making a light copy of the CAD |
| `server/db.ts` | Local storage (SQLite, `pit.db` in the settings folder). Keeps the last event data for a day |
| `robot/` | Robot link (Python). Reads NetworkTables ports 5810 (robot code) and 6810 (SystemCore), and copies logs over SSH |
| `scripts/` | `pit.ts` (runs everything), start at login for a Mac, and the network test |

## Credits

`robot/windup_robot/nt4.py`, the control word layouts, the SystemCore topic names and the rules for copying logs safely come from
[HOTWire](https://github.com/HOTprogramming/HOTWire) by FRC Team 67, under the MIT license
([robot/LICENSE-HOTWire](robot/LICENSE-HOTWire)).

## Event data

Nexus gives the queue, times, pits, announcements and parts requests. The Blue Alliance gives the schedule, scores, rankings, stream and
bracket results. Either key works alone, with less on the screen.

- If Nexus stops answering for 5 minutes, or an event doesn't use it for queuing, the schedule comes from The Blue Alliance.
- Without internet, the last data stays up, and the screen says how old it is.
- To save cellular data, Nexus is asked every 15 seconds and The Blue Alliance every 30, and only for what changed. When no event is
  near, it drops to every 10 minutes.
- Keys are in `config.json`, readable by this account only. They never go to the TV page.

`server/feeds/nexus.ts` and `tba.ts` read each service, `build.ts` puts them together, and `feed.ts` does the asking. The
rules about how Nexus really behaves, at the top of `build.ts`, come from notes recorded at real events by
[PitFUSION](https://github.com/mpking828/PitFUSION/blob/main/CLAUDE.md).

**Try it without keys:** run `npm run fake-feeds` in one terminal and `WINDUP_FAKE_FEEDS=http://localhost:3999 npm start` in another. Any 8
letters work as a key. Add `-- --from playoffs` to start later in the event.

**Test it with a real key before an event:** make a [Nexus demo event](https://guides.frc.nexus/guides/demo-event), type its code under Event,
and move its matches along while you watch the TV.
