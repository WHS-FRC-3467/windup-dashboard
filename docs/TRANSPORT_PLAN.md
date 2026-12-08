# Windup Transport: plan

_Status: BUILT (2026-11-08). Everything in §8 is implemented except J (decided: don't store driver info) and M (later, as its own app). Transport ships switched off, with Slack messages off (`transport.send_messages: false`)._
_Runs inside the hub described in [HUB_PLAN.md](HUB_PLAN.md)._

## 1. Goal

For events that need travel (competitions, some outreach), every attending student says **how
they're getting there and back**: team bus, a parent carpool, driving themselves, riding with
someone, or being dropped off. Students see their own ride on a dashboard page (and in Slack);
mentors see who is on which bus or car, who hasn't answered, and where seats are free.

## Decisions so far (2026-11-08)

| Area | Decision |
|---|---|
| Student sign-in | Sign in with Slack; any member of the team workspace gets a student view of their own data. |
| Modes | Team bus, parent carpool, driving self, and student drives others are all supported. **Admins choose per event which modes apply** (the event type's `modes` list is only the default). |
| Legs | "Getting there" and "getting home" are answered separately. |
| Carpools | Students offer their family's car (or their own, as a student driver); a mentor approves it before others can join. |
| Which events | Pulled from the Google Calendar integration. **Keyword rules** decide which events need transport, independent of the attendance event types. Starting rule: titles containing **"competition"** or **"event"**. |
| Buses | Created from **bus templates** in config when an event matches a rule; mentors can edit or add buses per event. Placeholder template: **pickup at Windham High School, capacity 30**. |
| Chaperones | **Mentors sign up to chaperone a bus** themselves (one per bus by default). |
| Permission slips | Transport shows each rider's Windup Attendance slip status (missing / submitted / verified). |
| Parent drivers | The **student offering the car types the parent's name and phone number**. |
| Driver phone numbers | Shown to riders, mentors and on the parent view for adult drivers and chaperones. **Student drivers' phones are not on the parent view yet**; a config flag (`parent_view.show_student_driver_phone`, default off) is the spot to turn it on later. |
| Parents | View-only secret link, **one per event**, no sign-in (HUB_PLAN §4a). |

## 2. How it fits with what exists

- **Events come from the existing `events` table** (the calendar sync). No new calendar work.
- **Which events need transport is decided by keyword rules**, using the same matching engine
  as event types (`title_contains`, `title_excludes`, `description_contains`, `title_regex`,
  `calendar`). First matching rule wins. Rules live in their own `transport:` block, so an event
  can need transport whether or not attendance posts it:

  ```yaml
  transport:
    enabled: true
    coordinators: []                    # Slack ids / emails who can manage transport without being admins
    pickup_locations:                   # reused in forms and templates
      - { id: whs, name: "Windham High School" }   # placeholder; add exact lot / map link later
    bus_templates:
      - id: standard_bus                # placeholder values
        label: "Team bus"
        capacity: 30
        depart: { location: whs, before_start: 90m }    # leaves 90 min before event start ("to" leg)
        return: { after_end: 0m }                        # leaves the venue at event end ("from" leg)
        chaperones: { min: 1, max: 1 }  # mentors sign up to chaperone (see "Chaperones" below)
    parent_view:
      show_student_driver_phone: false  # placeholder for later; adult drivers and chaperones always shown
    rules:
      - id: competition
        match: { title_contains: ["competition", "event"] }
        modes: [team_bus, carpool, drive_self, student_driver, parent_dropoff]   # default; admins override per event
        buses: [standard_bus]           # created automatically from templates
        deadline_before: 5d             # sign-ups close this long before the event
        reminders: [{ before: 7d }, { before: 2d }]
        require_slip: true              # show slip status; warn on manifests if not verified
        approval: { drive_self: true, student_driver: true, carpool: true }
  ```

  `"event"` is a broad keyword: it catches "Offseason Event" but would also catch e.g.
  "Outreach Event" or "Sponsor Event". Use the **Preview matching events** button before going
  live and add `title_excludes` for anything that shouldn't need transport. Blackout entries
  ("NO 3467 Meeting …") are always ignored.

- **Calendar sync change:** today the sync only keeps events that match an attendance event
  type. It will also keep events that match a transport rule (stored with no attendance type, so
  they're never posted as RSVP posts). A **"Preview matching events"** button on the Transport
  settings page shows which upcoming calendar events each rule catches, like the existing
  attendance preview, so keyword rules can be tuned before they go live.
- **Per-event override:** admins can turn transport on or off for a single event and change
  its modes and buses, regardless of the rules.
- If an event moves on the calendar, template-based departure times move with it, riders get an
  update DM, and the parent page shows the new times. If it's cancelled, everyone signed up and
  every driver is told.

- **Hooks into RSVPs:** clicking **I will attend** triggers a "How are you getting there?" DM,
  like the slip prompt does. Switching to **I will not make it** frees the student's seat and
  tells the driver.
- **Events with no attendance post** (matched only by a transport rule) have no Attend button,
  so the bot DMs the roster "Sign up for transport to _X_" when sign-ups open, and the student
  page lists them too.
- **Permission slips are paired from Windup Attendance:** for each rider, transport reads the
  `slips` row for the same event and shows **Missing / Submitted / Verified** (or "Not required"
  when the event type doesn't need slips, or the student isn't on the slip roster). It's shown on
  the mentor board, manifests, the student's own ride card ("Your slip hasn't been approved yet"),
  and as a ✔ / ✖ on the parent page (status only, never the photo). With `require_slip: true`,
  the evening-before DM and the manifest flag riders without a verified slip. Transport-only
  events have no slip unless the matching attendance type requires one.
- **Roster rule is the same as slips:** only members of the type's audience groups are reminded
  or counted as "no transport yet"; anyone attending can still sign up.

## 3. Transport modes

| Mode | What the student picks | What's tracked |
|---|---|---|
| **Team bus** | "Team bus" (or a specific bus if there are several) | Bus name, capacity, departure time + place, chaperone(s) |
| **Carpool: I'm a passenger** | A carpool from a list of offered cars with free seats | Which car; driver gets notified |
| **Carpool: my family is driving** | Offers a car and **types the parent driver's name and phone number**, plus seats, departure time + place, notes | Car with capacity; other students can join after mentor approval |
| **Driving myself** | "I'm driving myself" | Needs mentor approval if configured |
| **Student driver** | "I'm driving and can take N students" (+ own phone) | A car like a carpool, driven by a student; mentor approval required before others can join. Phone shown to riders and mentors, not on the parent view for now |
| **Parent drop-off / pick-up** | "A parent is dropping me off" | Nothing more |
| **Other** | Free text ("staying with grandparents near the venue") | Shown to mentors |

Each **leg** (to / from) is chosen separately, since "bus there, parent home" is common.
Multi-day events default to one trip each way, not per day (see §8 for daily).

## 4. Data model (new migration `0004_transport.sql`)

- `transport_event_settings`: per event: enabled, allowed modes (JSON, overrides the type's
  default), deadline override, locked flag. Edited by admins on the event's Transport tab.
- `transport_vehicles`: per event: kind (`bus` | `car`), label ("Bus 1", "Smith family Honda"),
  driver_kind (`parent` | `student` | `mentor`), driver Slack id (student/mentor drivers) or
  driver name typed by the student (parent drivers), **driver phone** (required for cars),
  offered_by (the student's Slack id), template_id (if created from a bus template), capacity,
  leg (`to` | `from` | `both`), depart_at, depart_location, notes, approved_by/at,
  status (`pending_approval` | `open` | `full` | `locked` | `cancelled`).
- `transport_chaperones`: (vehicle_id, mentor) → mentor email and/or Slack id, name, phone,
  signed_up_at, removed_by/at. One row per chaperone; the template's `chaperones.max` caps it.
- `mentor_profiles`: email/Slack id → phone, so a mentor enters their phone once and it's reused
  for every bus they chaperone (editable each time).
- `transport_signups`: (event, user, leg) → mode, vehicle_id (nullable), note, updated_at.
  Primary key `(event_id, user_id, leg)`, so a student has one answer per leg.
- `parent_links`: event_id, token hash (only the hash is stored), created_by, created_at,
  expires_at, revoked_at, view_count.
- `transport_log`: every change (who, old → new, by whom: student / mentor / system), same idea
  as `response_log` and `slip_log`. Shown to staff on the event's Transport board
  (`GET /api/transport/events/:id/log`, newest first, 100 at a time; people by name, never by email).
- Add `transport` to `reminders_sent.kind`.

Capacity is enforced on write in one D1 batch, so two students can't take the last seat.

## 5. Student experience

### In Slack
1. Click **I will attend** → DM: "How are you getting to _Week Zero_?" with buttons
   **Team bus · Join a carpool · My family can drive · Driving myself · Dropped off**.
2. Each button opens a small modal (pick a car with free seats, or enter car details).
3. Confirmation DM with the ride summary; later changes (time, place, driver) send an update DM.
4. Reminder DMs before the deadline to attendees with no answer; a "your ride tomorrow" DM the
   evening before: mode, departure time and place, driver/chaperone, who else is in the car.

### On the hub ("My transport" page, mobile-first)
- One card per upcoming event: my ride to and from, departure time and place (map link),
  driver/chaperone name and **phone (tap to call/text)**, the other riders, my permission slip
  status, and **Change** / **Clear** buttons until the deadline. A student who answered "not
  attending" can't pick a ride until they change that answer.
- If I offered a car (one per event and leg): my riders, seats left, how many are on its waiting
  list, and an **Edit / cancel car** button.

## 6. Mentor / coordinator experience

- **Event → Transport tab:** a board with one column per vehicle (bus or car) showing riders and
  free seats, plus columns for _Drive self_, _Dropped off_, _Other_, and **No answer yet**.
- Move a student between vehicles, clear a student's answer for a leg, add/remove buses, approve
  self-drivers and carpool drivers, and lock sign-ups. A vehicle's seats can't be cut below the
  riders already seated. Turning transport off for an event DMs everyone who had a ride or a car.
  _Not built:_ posting a summary to the event's Slack channel.
- **Log:** the board shows the event's transport log (who changed what, newest first).
- **Chaperones:** every bus shows **"Chaperone this bus"** to mentors. Clicking it signs the
  mentor up (asks for their phone the first time); **"Step down"** removes them. Buses with no
  chaperone are flagged on the board, on the hub home for mentors, and in a Slack DM/post to
  mentors within 3 days of the event (a DM to admins and coordinators with a **Chaperone** button,
  once per shortage: a bus that gets a chaperone and loses one again alerts again). Admins can
  also assign or remove a chaperone. The chaperone gets the bus's manifest and the evening-before
  summary. Mentors can do this from the dashboard (Google sign-in) or from the button in that DM.
  _Not built:_ a bus summary posted in the event's Slack channel with a **Chaperone** button.
- **Parent link:** one per event. "Copy parent link" / "Rotate link" buttons, and the view count.
- **Manifest export:** a CSV (`manifest.csv`) and a printable page (`manifest.html`: white page,
  one section per vehicle and leg, each vehicle on its own printed page, with the chaperones or
  driver and phone, riders with slip status, an on-board column and a sign-off line).
- **Departure roll call (optional):** a chaperone marks each rider "on board" on their phone, or
  reuses the rotating QR per vehicle. Shows who is missing before the bus leaves.

## 6a. Parent view (no login)

Secret per-event link (`/p/<token>`, see HUB_PLAN §4a). Read-only, phone-friendly, refreshes
itself every few minutes on event day. Shows:

- Event name, date, venue, and any "Updated" note if times changed.
- Each bus and car: label, chaperone or driver name, phone for chaperones and parent drivers
  (student drivers show name only until `parent_view.show_student_driver_phone` is turned on),
  departure time and place for each leg, and the riders' names with a slip ✔ / ✖.
- Students driving themselves or being dropped off, by name.
- Not shown: students with no answer, hours, attendance history, slip photos, Slack ids.

## 7. Questions

1. **Modes:** anything to add (public transit, flying for Championship)? For student drivers,
   should approval require a form on file (e.g. a parent's permission for the passenger), reusing
   the permission-slip upload?
2. ~~Legs~~ decided: separate.
3. ~~Who creates carpools~~ decided: students, mentor approves.
4. ~~Parent drivers~~ decided: the student types the parent's name and phone.
5. ~~Buses~~ decided: template placeholder (Windham High School, 30 seats), mentors sign up to
   chaperone. Still open: departure lead time (placeholder 90 min) and the exact pickup spot.
6. ~~Phone numbers~~ decided: student drivers' phones hidden on the parent page for now, behind
   a config flag.
7. ~~Keyword rules~~ decided: start with "competition" and "event"; tune with the preview.
8. **Does transport sign-up count as an RSVP?** (Picking a ride could imply "attending" so students
   don't have to answer twice.)

## 8. Feature options (pick any)

| Option | Effort | Notes |
|---|---|---|
| A. Core: modes, carpools with seat limits, buses, student page, mentor board, reminders | L | ✅ Built. |
| B. "Your ride tomorrow" evening DM | S | ✅ Built (`transport-tomorrow`). |
| C. Self-driver and carpool-driver approval by mentors | S | ✅ Built (per-rule `approval`). |
| D. Departure roll call (on-board check per vehicle) | M | ✅ Built: roll call page per vehicle and leg (`/transport/events/:id/rollcall/:vid`). |
| E. Bus/car manifests (print + CSV), with slip status | S | ✅ Built: CSV manifest and a printable page, with slip status. |
| F. Carpool matching hints: group riders by town / pickup spot | M | ✅ Built with a pickup-spot list: students pick their usual spot; nearby carpools are listed first; the board groups unanswered students by spot. |
| G. Waitlist when the bus or a car is full, auto-promote when a seat frees | S | ✅ Built: waitlist with automatic promotion when a seat frees. |
| H. Per-day legs for multi-day events (e.g. hotel ↔ venue shuttles each day) | M | ✅ Built, off by default (`rules[].daily_shuttle`): one shuttle per day of a multi-day event. |
| I. Bus templates in config | S | ✅ Built (all-day events leave at a set time of day). |
| N. Parent view-only link | S | ✅ Built. |
| J. Driver/vehicle info on file (license/insurance checked) reused across events | M | ❌ Decided: not stored. Students type driver details each time. |
| K. Map link / shared pickup locations list in config | S | ✅ Built: map links for pickup spots (`map_url` or a maps search) and venues. |
| L. Mileage log for parent drivers (reimbursement or volunteer hours) | S | ✅ Built: miles per car (mentors, or the offering student after the event) and a mileage CSV. |
| M. Same engine reused for **hotel rooming** later (rooms = vehicles, beds = seats) | — | Later: its own app if wanted. |

## 9. Tests to write

- Capacity race: two signups for the last seat → exactly one succeeds.
- RSVP → not attending frees the seat and notifies the driver; re-attending prompts again.
- Deadline lock, reminders sent once, roster-only reminders.
- Student endpoints return only the signed-in student's own data.
- Config: `transport` block defaults keep existing YAML valid.
- Keyword rules: matching, first-rule-wins, transport-only events kept by sync but never posted.
- Bus templates: departure times follow the event when the calendar time changes.
- Chaperones: sign-up respects `max`, step-down works, unchaperoned buses are flagged; only
  mentors/admins can sign up.
- Parent view hides student drivers' phones unless the flag is on.
- Slip pairing: Missing / Submitted / Verified / Not required for each rider.
- Parent link: valid token works without cookies; revoked, expired or wrong tokens get 404;
  the page never contains unanswered students, Slack ids or slip file links.
