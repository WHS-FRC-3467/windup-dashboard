# Windup Pit

The pit half of Windup Dashboard. It runs on the pit Mac mini, shows on the TV and reads the robot
over Ethernet. Working now: Setup (phase 0), Match (phase 1), Crew and Gear (phase 2), Robot (phase 3), the
pit test (phase 4), match reports and replay (phase 5), the 3D
model (phase 6), and shifts and call to pit through Windup Dashboard.

**The live match data has only been tested against a stand-in** written from Nexus's and The Blue
Alliance's documentation, not the real services.

It never controls the robot. It only reads, and it stops reading when the robot is on the field. The pit test is run by robot
code, from the Driver Station.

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

**5. Connect it to Windup Dashboard** for shifts and call to pit. An admin opens Windup Pit → Checklist and Mac mini there and makes
a key. Press 0 on the TV and paste it into **Dashboard key**. Everything else works without this step.

**6. Add the event data keys.** Get one from [frc.nexus/api](https://frc.nexus/api) and one from
[thebluealliance.com/account](https://www.thebluealliance.com/account). Press 0 on the TV and paste each into its box. The event is picked by
date, and its stream is found by itself. Type an event code, like `2027njfla`, only to use a different one.

**7. Restart the Mac and check that everything comes back.** Turn on automatic login first (System Settings →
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
| `npm run mac:status` | Shows what is running and where the logs are |
| `npm run mac:install` | Installs, or updates after a `git pull` (run `npm ci` first) |
| `npm run viewer` | Gets the latest log viewer and robot model from the team's log-viewer repo. Needs internet. Done by the first install |
| `npm run mac:uninstall` | Stops everything and removes it from login |

Settings and logs are in `~/Library/Application Support/Windup Pit`. To use another robot address or
team, edit `config.json` there (`robotHost`, `team`) and run `npm run mac:install` again.

## Crew screen

**Checklist.** Every match starts with a blank list, and the old one stays in the records. With no match coming up it
says "Practice"; use **Start over** for a new one. **Edit list** changes the items for every match. Once an admin saves a list in
Windup Dashboard, it is changed there instead.

**Pit crew** shows once the Mac mini is connected to Windup Dashboard: who is on shift now and next, and **Call to pit**, which posts in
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

A report is made for every log in `robot-logs`, newest first, a second or two each. **Worth a look** names what went wrong:
brownouts, devices that dropped out, lost connections, CAN errors, hot motors, and motors working much harder or less than in
earlier matches. Devices that drop at the same instant are shown as one problem, because they usually share a wire.

Brownouts turn red when there were more than usual, so a robot that always browns out doesn't show every match in red. The
limits are in `shared/logReport.ts`. They are our own starting points, set from the 58 logs of 2026.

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
the screen, and nothing is saved. Batteries, borrowed tools and match reports are made up too, and those reports have no log to replay. Stop the installed copy first (`npm run mac:uninstall`), because both use the same port.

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
(cd robot && .venv/bin/python tests/fake_robot.py)               # terminal 2 (--battery "Battery 8", --missing Hood, --pit-test, --fms, --enabled, --no-code)
(cd robot && .venv/bin/python -m windup_robot --robot 127.0.0.1 --no-logs) # terminal 3
```

Open <http://localhost:3467>. Before a pull request, run `npm run typecheck`, `npm test`, `npm run build` and,
in `robot/`, `.venv/bin/python -m pytest`.

## On Windows

Everything works on Windows for testing or as a spare, except that it doesn't start by itself at login: the installer is only
for the Mac. Install Node.js 24 and Python 3.10 or newer, then run these in PowerShell from the `pit` folder:

```powershell
npm ci
npm run build
python -m venv robot\.venv
robot\.venv\Scripts\python -m pip install -r robot\requirements-dev.txt
npm run viewer      # optional: replays and the 3D model
```

`npm run demo` needs nothing else. For a real robot, set the PC's Ethernet to the same address as in step 2 above, and use two windows:

```powershell
npm start                                                   # window 1, in pit
cd robot; .venv\Scripts\python -m windup_robot              # window 2, in pit
```

Without a robot, run `cd robot; .venv\Scripts\python tests\fake_robot.py` in a third window, and add `--robot 127.0.0.1 --no-logs`
to the command in window 2. Then open <http://localhost:3467>. Settings and logs are in `.windup-pit` in your user folder.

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
| `robot/windup_robot/report.py`, `shared/logReport.ts`, `server/logReports.ts` | Match reports: measuring a log, deciding what is worth a look, and making one per log |
| `server/replay.ts`, `scripts/viewer-setup.ts` | Serving the team's log viewer, and installing it |
| `shared/model.ts`, `server/modelNotes.ts`, `web/src/robotView.ts`, `scripts/model.ts` | The 3D model: notes, drawing it, and making a light copy of the CAD |
| `server/db.ts` | Local storage (SQLite, `pit.db` in the settings folder). Keeps the last event data for a day |
| `robot/` | Robot link (Python). Reads NetworkTables ports 5810 (robot code) and 6810 (SystemCore), and copies logs over SSH |
| `scripts/` | Mac installer and network test |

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
