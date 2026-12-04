# Windup Print (plan)

Windup Print runs the shop's Bambu Lab 3D printers from the dashboard: bring in a part (upload or
Onshape), slice it with a team preset, pick a printer and a loaded spool, check the bed on the
live camera and start it. It also shows every printer's status, AMS spools and livestream, keeps
a queue with mentor approval, and lets students ask for prints.

**Status: plan only. Nothing here is built yet.** The interface draft is a design canvas
(Printers, printer detail, the three-step New print wizard, Queue, Settings and the phone page
behind the printer's QR sticker); ask an admin for the link.

Like Windup CAM, it **makes code that runs a machine**, so the rules in "Safety" below are not
optional. It is **off by default**, sends no Slack messages until switched on, and its connector
tools can never start, pause or stop a printer.

## The printers

| | X2D | A2L |
|---|---|---|
| Network | Wi-Fi | 2.4 GHz Wi-Fi only, no Ethernet port |
| Spools | AMS | AMS Lite |
| Camera | RTSPS video (port 322), smooth | Low frame rate, up to 1080p. Protocol not confirmed yet; probably the JPEG-over-TLS stream the A1 uses (port 6000) |
| Settings needed | LAN Only, Developer Mode, **and** LAN Only Liveview (a separate switch, or the camera never connects) | LAN Only, Developer Mode |
| Lost in LAN Only mode | Bambu Handy, cloud print history | Bambu Handy, cloud print history, camera-assisted alignment |

"LAN mode" is Bambu's name for controlling the printer over the local network instead of Bambu's
cloud. It works over Wi-Fi; it does not mean an Ethernet cable.

Since Bambu's 2025 "Authorization Control" firmware, third-party software can only send commands
(upload, start, pause, stop) to a printer in **LAN Only mode with Developer Mode on**. Whether
read-only monitoring (status and camera) still works in normal cloud mode is reported differently
by different sources; the first test below settles it. If it does, phase 1 can ship without
giving up Handy.

## Shape

The Worker runs on Cloudflare and cannot reach printers on the shop network. A small **print
bridge** on a computer in the shop (a Raspberry Pi or old PC, always on) talks to the printers
locally and connects **outbound** to the Worker, so the school network needs no port forwarding.

```
Browser / phone / Claude
   |
Windup Dashboard Worker (this repo)     sign-in, roles, queue, presets, files, approvals, audit,
   |                                    Slack (when on), Claude connector
   |  HTTPS, bridge polls /api/print/bridge/* with a signed token (outbound from the shop)
   |  camera: Cloudflare Tunnel behind Cloudflare Access (outbound from the shop)
windup-print-bridge (shop computer)     printer access codes, MQTT, FTPS upload, slicer CLI,
   |                                    go2rtc camera relay, re-checks before every start
   |  shop printer Wi-Fi
X2D, A2L                                MQTT/TLS 8883, FTPS 990, camera 322 / 6000
```

The bridge is to Print what windup-cam is to CAM: the Worker owns people, permissions, the queue
and files; the bridge owns the machines. It lives in its own repo
(`WHS-FRC-3467/windup-print-bridge`, to be created) as a Node service shipped as a Docker image.

### Network

School Wi-Fi often isolates clients from each other, which would stop the bridge reaching the
printers even though everything shows as connected. The recommended setup is a cheap dedicated
router that broadcasts a 2.4 GHz shop-printers network: the printers and the bridge join it, and
the router uses the school network only for internet. IT then approves one device instead of
changing their Wi-Fi.

### Bridge protocol

- The bridge polls `GET /api/print/bridge/poll` every 2–3 s while any printer is busy or the shop
  is open, and every 30 s otherwise. It sends printer status (state, progress, layer, temperatures,
  AMS trays, error codes from the printer) and gets back commands waiting for it.
  Fast polling only while the shop is open keeps the Worker well under the free plan's
  100k requests a day.
- Commands: `slice`, `upload_and_start`, `pause`, `resume`, `stop`, `light`, `snapshot`.
  Each has an id; the bridge reports `accepted`, `done` or `refused` with a reason.
- The bridge authenticates with a token made at pairing (Settings → Shop bridge), stored as a
  hash in D1, rotatable. Every bridge call checks it; a missing or wrong token gets 401.
- Later, if polling feels slow, a Durable Object WebSocket can replace it without changing the
  commands.

### Camera

- The bridge runs **go2rtc**: RTSPS from the X2D and the A2L's stream go in, WebRTC (and MJPEG as
  a fallback) come out.
- It is served through a **Cloudflare Tunnel behind Cloudflare Access**, limited to the team's
  Google accounts, so video never passes through the Worker and doesn't count against its
  requests. The dashboard embeds the stream for staff; students see only their own printer, and
  only while their job runs.
- **Snapshots** (for the bed check, the timeline and the connector) go through the bridge's
  `snapshot` command and are stored with a timestamp. A snapshot is what the bed check relies on;
  the live video is a convenience.
- If the A2L's camera turns out to be too slow or badly angled for the bed check, a USB webcam on
  the bridge pointed at the plate takes its place in go2rtc.

## Slicing

- The bridge runs the **Bambu Studio CLI** (OrcaSlicer CLI as a fallback):
  `--slice 0 --load-settings "machine.json;process.json" --load-filaments filament.json --export-3mf`.
  The output is the `.gcode.3mf` the printers take, with print time, grams per filament and a
  plate thumbnail.
- STEP files are converted on the bridge as well. No slicing happens in the Worker or in a browser
  (there is no maintained browser build of a Bambu-compatible slicer).
- **Presets** are Bambu Studio profiles an admin imports (process + filament JSON). The machine
  profile comes from the printer chosen in step 3, so a slice is redone if the printer changes.
- **Adjustments**: each preset lists which settings people may change and within what range
  (layer height, walls, infill % and pattern, supports, brim, nozzle and bed temperature within
  the filament's range). The Worker checks every override against those limits before the slice
  is sent, and the bridge checks again. Overrides are saved with the job so a reprint is exact.

## The pages

| Page | Path | Who |
|---|---|---|
| Printers | `/print` | Staff; students see a "My prints" version |
| Printer detail and livestream | `/print/printers/:id` | Staff |
| New print: part | `/print/new` | Staff and students |
| New print: slice and preview | `/print/new/:draft/slice` | Staff and students |
| New print: printer and start | `/print/new/:draft/send` | Staff start; students only submit |
| Queue (Needs approval, Queued, Printing, History) | `/print/queue` | Staff |
| My prints | `/print/mine` | Students |
| Bed cleared (QR sticker) | `/print/bed/:printer` | Anyone signed in (Slack or Google) |
| Settings → Windup Print | Settings page, `s-print-*` sections | Admins |

What each one does:

- **Printers**: a card per printer with live camera, state (Idle, Printing 62%, Finished · needs
  clearing, Error with the printer's code), job, time left, AMS trays (material, colour, remaining
  for RFID spools), and a "Mark bed cleared" button. A banner says whether remote start is
  allowed right now (see "Safety"). Sidebar: up next, waiting for approval, this week.
- **Printer detail**: large livestream with light and snapshot, temperatures, layer, a timeline
  (errors, first layer done with snapshot, who started it after which bed check, who cleared the
  bed), Pause / Stop for admins, and per-person notification choices.
- **New print, step 1 (Part)**: upload STL, 3MF, STEP or OBJ, or import from Onshape. A three.js
  plate view with lay on face, rotate, scale, copies, auto-arrange and center, and "fits X2D /
  fits A2L" badges.
- **Step 2 (Slice and preview)**: preset cards, the allowed adjustments, Slice. A G-code preview
  of `plate_1.gcode` from the 3MF (the `gcode-preview` library or a small three.js renderer):
  layer slider, colour by feature (walls, infill, top/bottom, support) and toolhead playback.
  Print time, grams, cost (from the filament's price in Purchases) and slicer warnings.
- **Step 3 (Printer and start)**: printer cards (ready, busy until ~time, needs clearing), filament
  mapping from the slice's filaments to live AMS trays (only trays with the same material are
  offered; a colour mismatch only warns), options (bed levelling, flow calibration, timelapse,
  DM the requester), then the **bed check** and **Start** or **Add to queue**. Students get one
  button, "Submit for approval".
- **Queue**: approve or decline student requests, reorder, "Start now…" (opens the step-3 bed
  check for that printer), reprint, and "Reprint latest Onshape" (imports the newest version of
  the same part and slices it with the same settings).
- **Bed cleared (phone)**: opened from the QR sticker on the printer. Shows the camera and the
  finished job, and has one large button, "I took the print off. Bed is clear.", plus "Print
  failed" and "Plate needs cleaning". It never starts anything.
- **Settings**: shop bridge (status, versions, pairing token), printers (name, model, nozzle,
  whether LAN Only / Developer Mode / Liveview are on as the bridge reports them, enabled, QR
  stickers, empty-bed reference photos), presets (import, who may use, adjustable limits), rules,
  messages.

## Safety

The main risk is starting a print on a plate that still has a part on it, or on a printer nobody
is near. These rules hold everywhere, including the API and the connector:

1. **Nothing starts on its own.** A queued job waits until a person presses Start. No job, cron
   or connector tool starts, resumes or reprints a printer.
2. **Bed state.** When a print finishes, fails or is stopped, the printer becomes **Needs
   clearing**. It becomes ready only when someone marks the bed cleared (dashboard or QR sticker),
   and that is logged with who and when.
3. **Fresh bed check.** Start needs a snapshot newer than `print.snapshot_max_age_s` (default 30 s)
   shown to the person, and them ticking "I can see the plate is installed and nothing is on it".
   The start request carries the snapshot id; the Worker refuses an old or missing one.
4. **Someone in the shop.** With `print.require_checkin` on (the default), Start works only while
   an attendance event is in progress and at least one staff member is checked in (Windup
   Attendance check-ins). Otherwise jobs can be queued but not started.
5. **The bridge checks again** before uploading: printer idle, bed marked cleared since the last
   print, the AMS trays still match the mapping, the nozzle matches the slice. It refuses
   otherwise. The Worker is not the only gate.
6. **Who may start**: staff (admins and mentors). Students submit; a mentor approves and starts.
   **Pause and stop** are admin-only unless `print.mentors_can_control` is on. Every start,
   pause, stop and bed-cleared mark goes through `audit()` and the printer's timeline.
7. **Empty-bed hint**: comparing the snapshot with the reference photo of the empty plate can warn
   ("something may be on the plate") but never counts as the check.
8. **Access codes stay on the bridge.** The Worker never stores printer access codes, IPs or
   serial-number secrets beyond what it needs to label printers.

## Who may do what

| | Student (Slack) | Mentor | Admin |
|---|---|---|---|
| See printers and livestream | Own job's printer, while it runs | Yes | Yes |
| Upload / import, slice, preview | Yes | Yes | Yes |
| Submit a job for approval | Yes | Yes (auto-approved) | Yes (auto-approved) |
| Approve or decline jobs | | Yes | Yes |
| Start a job (with bed check) | | Yes | Yes |
| Mark bed cleared | Yes (QR or dashboard) | Yes | Yes |
| Pause / stop | | If `print.mentors_can_control` | Yes |
| Presets, printers, bridge, rules | | | Yes |
| Spending and cost | No | Yes | Yes |

## What goes in this repo

| Path | What it is |
|---|---|
| `src/apps/print/index.ts` | The `HubApp`: API at `/api/print`, cron jobs, connector tools |
| `src/apps/print/api.ts` | `/api/print`: printers, jobs, drafts, presets, queue, approvals, bed cleared |
| `src/apps/print/bridge.ts` | `/api/print/bridge/*`: pairing, poll, status, command results, file upload/download for the bridge |
| `src/apps/print/ops.ts` | **All writes** (jobs, approvals, starts, bed state, presets), with the safety checks |
| `src/apps/print/onshape.ts` | Import as STL/3MF, reusing CAM's per-person Onshape OAuth and token storage (`src/apps/cam/onshape.ts`) |
| `src/apps/print/notify.ts` | The only Slack send path; checks `print.send_messages` (like Transport's `dm()`) |
| `src/apps/print/mcp.ts` | `print_*` connector tools |
| `src/apps/print/types.ts` | DTOs and the bridge JSON contract |
| `dashboard/src/apps/print/` | Pages listed above, the three.js plate view and G-code preview |
| `migrations/0019_print.sql` | `print_printers`, `print_presets`, `print_jobs`, `print_job_files`, `print_events`, `print_bridge` |

Onshape import moves the shared OAuth helpers out of `src/apps/cam/onshape.ts` into a small shared
module if both apps need them, rather than keeping a second copy.

### Data

- `print_printers`: id, name, model, serial (display only), nozzle, enabled, `bed_state`
  (`ready` | `needs_clearing` | `needs_cleaning`), `bed_cleared_by/_at`, last status JSON and when
  it was received.
- `print_presets`: name, Bambu process and filament JSON, material, who may use, adjustable
  settings with limits.
- `print_jobs`: requester (Slack id or staff email), source (upload / Onshape link, version and
  microversion), preset, overrides, status (`draft`, `submitted`, `approved`, `queued`,
  `printing`, `finished`, `failed`, `stopped`, `declined`), printer, tray mapping, slice results
  (time, grams), approved/started by and when, the bed-check snapshot id.
- `print_events`: the timeline (status changes, printer errors, first layer, starts, stops, bed
  marks, snapshots).
- `print_bridge`: token hash, last seen, versions.
- Files (models, `.gcode.3mf`, thumbnails, snapshots) in KV like `CAM_FILES`, under a new
  `PRINT_FILES` namespace; values are capped at 25 MB, which covers normal parts. If big 3MFs
  become common, move to R2. Sliced files are kept for `print.keep_days` (default 30).

### Config (`print.*`, defaults in `src/config/schema.ts`)

| Setting | Default | What it does |
|---|---|---|
| `hub.apps.print.enabled` | off (`APPS_OFF_BY_DEFAULT`) | The app switch |
| `print.send_messages` | false | Nothing reaches Slack while false |
| `print.require_checkin` | true | Start only while staff are checked in at an event |
| `print.snapshot_max_age_s` | 30 | Oldest snapshot a start accepts |
| `print.students_can_submit` | true | Students may submit jobs |
| `print.mentors_can_control` | false | Mentors may pause and stop |
| `print.free_channel` | empty | Channel for "printer free" posts |
| `print.keep_days` | 30 | How long sliced files are kept |
| `mcp.apps.print` | enabled, write off | Connector tools (they read student names) |

### Slack (only with `print.send_messages`)

Through `notify.ts` and `SlackClient.postDm` with new `DmMeta` kinds in `src/slack/dmLog.ts`:
`print_finished`, `print_failed`, `print_first_layer`, `print_approved`, `print_declined`. A post to
`print.free_channel` when a printer becomes ready. Each person chooses which DMs they get.

### Purchases

The filament's price per kg (from Purchases) gives the cost shown in step 2 and History. Grams
used are subtracted from a per-material stock count; when it falls below a set amount, the
dashboard offers a pre-filled part request. Students never see cost.

## Claude connector (`src/apps/print/mcp.ts`)

| Tool | Access | What it does |
|---|---|---|
| `print_list_printers` | read | State, job, time left, AMS trays, bed state |
| `print_queue` | read | Waiting, queued and printing jobs (names, no emails) |
| `print_get_job` | read | One job with its settings and thumbnail (via `withImages()`) |
| `print_camera_snapshot` | read, staff | A current snapshot of one printer, as an image |
| `print_submit_job` | write | Adds a job from an uploaded or Onshape part **to Needs approval** |

No tool starts, pauses, stops or reprints a printer, marks a bed cleared or sends Slack messages.
Plus `test/mcp-print.test.ts` as for the other apps.

## Phases

1. **Watch only.** Bridge with pairing and polling, printer cards, AMS trays, livestream through
   the tunnel, bed state and the QR page. No commands except `snapshot` and `light`.
2. **Print a ready file.** Upload a `.gcode.3mf` sliced in Bambu Studio, tray mapping, bed check,
   start, queue, approvals, pause/stop, timeline, audit.
3. **Slice in the dashboard.** Presets and limits, bridge slicing, plate view, G-code preview,
   Onshape import, reprint latest.
4. **Extras.** Slack messages, Purchases cost and stock, connector tools, empty-bed hint.

## First test (before any code)

On the shop computer that will run the bridge, with a short throwaway script:

1. Ping both printers by IP. No answer means client isolation; set up the shop-printers router.
2. With the printers still in cloud mode, try to read MQTT status and the camera. If it works,
   phase 1 doesn't need Developer Mode.
3. On one printer, turn on LAN Only, Developer Mode and (X2D) LAN Only Liveview, and check that
   an FTPS upload and an MQTT `project_file` start work.
4. Look at the A2L camera: protocol, frame rate, and whether it shows the whole plate.

## Decisions still open

- Remote start only while staff are checked in, or at any time?
- Students submit and mentors approve and start: is that the right split?
- Pause and stop: admins only, or mentors too?
- Is the A2L camera enough for the bed check, or does it need a USB webcam on the bridge?
- Is giving up Bambu Handy acceptable on both printers?

## Sources

- [Bambu Lab A2L specifications](https://bambulab.com/en/a2l/specs)
- [SimplyPrint: A2L compatibility (Wi-Fi only, LAN mode, authorization control)](https://simplyprint.io/compatibility/bambu-lab-a2l)
- [Printer Tools: X2D LAN mode setup](https://printertools.app/blog/guides/connect-bambu-lab-x2d-lan)
- [open-bamboo-networking PR #106: X2D needs LAN Only Liveview for the camera](https://github.com/ClusterM/open-bamboo-networking/pull/106)
- [Bambu wiki: enable LAN mode](https://wiki.bambulab.com/en/knowledge-sharing/enable-lan-mode)
