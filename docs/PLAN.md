# Windup Dashboard — Implementation Plan

_Status: APPROVED (2026-11-04). Repo: WHS-FRC-3467/windup-dashboard_

## 1. Decisions so far

| Area | Decision |
|---|---|
| Backend hosting | Cloudflare Workers (free tier). Data in Cloudflare D1 (SQLite). Code lives in GitHub and GitHub Actions deploys it. |
| Dashboard hosting | Served by the same Worker, so login cookies work on one site without cross-site setup. GitHub Pages hosts the setup docs only. |
| Dashboard login | Google sign-in. Two email allowlists: **viewers** (read-only) and **admins** (also change settings, check-ins and slips). |
| Settings | Edited in a dashboard Settings page. Saving commits `config/config.yaml` to the repo through the GitHub API. Repo edits work too and sync on deploy. |
| Weekly meetings | One Slack post per meeting, published on a configurable day and time for the coming week. |
| Other types (e.g. competitions) | Each is published a configurable lead time before the event (e.g. 21 days) to its own channel. |
| Post contents | Event details, **I will attend** / **I will not make it** buttons, and a live list of names under each answer. |
| Calendar changes | A sync edits the post when the time or location changes. If the event is cancelled, the post is marked CANCELLED, its buttons are disabled, and everyone who said they'd attend gets a DM. Admins can also cancel (with an optional reason) and reinstate an event from its dashboard page; the calendar never reverts that. |
| Permission slips | When a student clicks Attend on a competition that needs a slip, the bot DMs them an upload button. That opens a Slack form for photos, which are saved to a Google Drive folder per event. Admins can also tick "received" by hand on the dashboard. |
| Check-in | Admin shows a **rotating QR** (changes about every 30 s). The student scans it and signs in with Slack once; the phone is remembered after that. Scans count only while an admin is displaying the code and the time is inside the event's window. Late scans are flagged. |
| Hours | A check-in earns the event's scheduled length in hours. |
| GitHub | Repo lives in the `WHS-FRC-3467` org (https://github.com/WHS-FRC-3467). |
| Slip storage | Drive folder `1zMT1lmTU1eZRwcEn7xR7ctX7pmkGUt9G`. The bot makes one subfolder per event inside it. |
| Who counts as "no response" | Members of the Slack **user groups** set for each event type (e.g. `@students`), minus an exclude list. Reminders and the "No response" list use these groups, not channel membership. |
| Calendar | `c_22c32bfa…@group.calendar.google.com` ("Team 3467 Calendar"). Meetings are "Team Meeting - WHS". Competitions are all-day events ("… Offseason Event", "Week Zero Scrimmage", "… Championship"). |
| "NO 3467 Meeting" entries | Never posted. They cancel that day's meetings (the per-type `blackout` rule). Already-posted meetings are marked CANCELLED, with the reason. |
| Team Parent Meeting | Not posted. |
| Outreach / other | A third type (Kickoff, Demo, Open House), posted 7 days ahead to its own channel. |
| All-day hours | Fixed hours per day (`all_day_hours_per_day`, default 8). |
| Extras in v1 | Reminders to people who haven't answered, CSV export, per-person history, manual post/repost, response lock, hours and attendance rate. |

## 2. Architecture

```
Google Calendar ──(service account, read)──┐
                                           ▼
 GitHub repo ──Actions deploy──▶ Cloudflare Worker  ◀── Slack (button clicks, forms, Sign in with Slack)
   ▲   config/config.yaml           │  cron every 5 min: publish, sync, remind, lock
   └──── dashboard commits ─────────┤  D1 database: events, responses, log, check-ins, slips
          via GitHub API            │  serves the dashboard and its API
                                    ▼
                        Google Drive (Shared Drive) ◀── permission slip photos
```

- **Scheduling:** a Cloudflare cron runs every 5 minutes and compares the current time (in the configured timezone, default `America/New_York`) against each event type's publish rule. A `job_runs` table records each job so nothing is posted twice.
- **Slack's 3-second limit:** a button click is verified with Slack's signing secret and acknowledged right away. The database write and the post update run in the background (`ctx.waitUntil`).
- **Calendar access:** a Google service account. The team calendar is shared with its email, read-only. Change tracking uses Calendar sync tokens.
- **Config flow:**
  1. Admin saves on the Settings page.
  2. The config is checked against the schema.
  3. It is written to D1, so it takes effect immediately.
  4. It is committed to `config/config.yaml` through the GitHub API, recording who changed it. The file's last-known version is checked first so a newer change isn't overwritten.
  5. On every push, the deploy workflow also copies the repo config into D1, so hand edits to the file apply too.

## 3. Configuration (`config/config.yaml`)

```yaml
timezone: America/New_York
calendars: ["team3467.org_xxxxx@group.calendar.google.com"]
access:
  admins:  ["admin@team3467.org"]
  viewers: ["mentor1@team3467.org"]
roster:
  default_usergroups: ["S0STUDENTS"]   # Slack user groups whose members are expected to respond
  exclude_slack_users: []              # e.g. specific people who shouldn't count as "no response"
slips:
  drive_parent_folder: "1zMT1lmTU1eZRwcEn7xR7ctX7pmkGUt9G"
event_types:                       # first match wins
  - id: competition
    match: { title_contains: ["competition", "district"], title_excludes: [] }
    channel: C0COMPETE
    audience: { usergroups: ["S0STUDENTS", "S0TRAVEL"] }   # optional override of default_usergroups
    publish: { mode: lead_time, lead: 21d, at: "09:00" }
    reminders: [{ before: 7d }, { before: 2d }]
    response_lock: { before_start: 3d }
    permission_slip: { required: true, deadline_before: 7d }
    checkin: { enabled: true, opens_before: 60m, late_after: 30m }
    counts_for_hours: true
  - id: meeting
    match: { title_contains: ["meeting"] }
    channel: C0MEETING
    publish: { mode: weekly, day: sunday, at: "18:00", horizon: 7d }
    reminders: [{ before: 24h }]
    response_lock: { before_start: 0m }
    checkin: { enabled: true, opens_before: 30m, late_after: 10m }
    counts_for_hours: true
```

Matching also supports `calendar`, `description_contains` (e.g. a `#competition` tag) and regex. You can add more event types, such as outreach events, without code changes.

## 4. Data model (D1)

- `events`: calendar event ID, type, title, start and end time, location, status (scheduled / changed / cancelled), Slack channel and message ID, published-at, lock time, and a fingerprint of the details last posted.
- `responses`: each person's current answer per event (attending / not attending) and when it was last changed.
- `response_log`: an entry for every click: who, which event, new answer, previous answer, time, and whether it was late or rejected because responses were locked. This powers the **Activity** tab, showing first sign-ups and later changes.
- `slack_users`: cached names, avatars and emails from Slack.
- `checkins`: event, user, time, method (QR scan or manual), late flag, and which admin entered it if manual.
- `qr_displays`: which admin is showing the code, and until when (renewed while the display page is open).
- `slips`: event, user, status (missing / submitted / verified / rejected), Drive file IDs, submitted time, and which admin verified it.
- `config`: current YAML, version, who changed it and when.
- `job_runs`, `sessions`, `audit_log`: job records, login sessions, and a log of admin actions.

## 5. Features

### Slack
- **Event post:** title, date and time, location, description excerpt, and a link to the calendar event. It has two buttons, a list of names under each answer, and a "No response yet (n)" count.
- **Button click:** records the answer, logs it, updates the post, and sends a private confirmation. Clicking again changes the answer, and the change is logged.
- **Response lock:** after the lock time, clicks get a private "Responses are closed" message. The attempt is still logged and flagged as late.
- **Reminders:** at each configured time before the event, people who haven't answered get a DM with the same buttons. "Haven't answered" means members of the event type's Slack user groups who haven't responded, minus the exclude list. Group membership is refreshed from Slack every hour. Each answer also shows which group the person is in, so the dashboard can break attendance down by group.
- **Calendar changes:** time or location changes edit the post with an "Updated" note. Cancellation strikes the post through, disables the buttons, and DMs everyone who said they'd attend.
- **Permission slips:** clicking Attend on an event that needs a slip sends a DM with an "Upload permission slip" button. That opens a Slack form for one or more photos. The bot downloads the photos and saves them to the event's Drive folder as `<Student Name> - <date>`. Students who still haven't submitted get reminders before the slip deadline.

### Check-in (rotating QR)
- Admin opens Event → **Show check-in QR** in full screen. The code changes every ~30 s and contains the event, a 30-second time slot and a signature. Codes from the current and previous slot are accepted.
- The student scans it, signs in with Slack once (remembered for 180 days), sees "Checked in ✔", and the check-in is recorded. If the event window is closed or no admin is displaying the code, they see a clear error.
- Admins can check students in or out by hand from the event page (recorded as manual).

### Dashboard (Google sign-in)
- **Events:** upcoming and past events, filterable by type. Each event shows:
  - who is attending, who isn't, and who hasn't answered, plus check-in status, late flags and slip status;
  - admin buttons: Show QR, manual check-in, verify a slip or open it in Drive, repost, and post now.
- **Activity:** a feed of every response change (first sign-up vs. changed answer, old → new, time), filterable by person, event and date range.
- **People:** each person's full history: responses, check-ins, hours (split into core, bonus and volunteer by the event type's `hours_category`), attendance rate (checked in ÷ core events since they first appeared; optional bonus and volunteer events never count against it), and slips.
- **Settings (admin only):** a form for each config section, a raw YAML view, a "Preview matching events" check against the live calendar, and Save, which applies the change and commits it. It also shows the change history and its commit links.
- **CSV export:** for the events list, a single event's attendance, the activity log, and hours by person and date range.

## 6. Repository layout

```
/worker            TypeScript Worker (Hono router)
  src/slack/       message building, signature check, button clicks, forms, Sign in with Slack
  src/google/      service-account login, Calendar sync, Drive upload, Google sign-in
  src/jobs/        cron jobs: publish, sync, remind, lock, slip reminders
  src/checkin/     QR codes and the scan flow
  src/api/         dashboard API, login, CSV export, config save and commit
  migrations/      D1 database setup scripts
/dashboard         Vite + React app, built into the Worker's static files
/config            config.yaml + config.schema.json
/docs              SETUP.md (published to GitHub Pages)
/.github/workflows ci.yml (lint, typecheck, tests, config check), deploy.yml (migrations, config sync, wrangler deploy)
slack-app-manifest.yaml
```

## 7. Build order (with subagents)

1. **Foundation** (me): repo structure, config schema and loader, D1 setup scripts, Worker skeleton, CI and deploy workflows, local dev setup.
2. **In parallel, with subagents on separate folders:**
   - A. Slack: message layout, button clicks, response lock, cancellation updates, reminders.
   - B. Google: service-account login, Calendar sync and change detection, event matching, cron publish jobs.
   - C. Dashboard: Google sign-in, viewer and admin roles, Events / Activity / People / Settings pages, CSV export.
   - D. Check-in and slips: rotating QR, Sign in with Slack, upload form, saving to Drive.
3. **Integration** (me): connect the parts and add the config save-and-commit flow.
4. **Tests:** unit tests for event matching, schedule timing, QR signing, Slack signature checks and lock logic. Simulated tests of a button click updating a post, and of the weekly publish run.
5. **Docs:** SETUP.md with step-by-step setup for Slack (manifest import), Google Cloud (service account and sign-in credentials), the Shared Drive, Cloudflare (D1, secrets) and GitHub (repo secrets).

## 8. What you'll need to set up (I'll provide step-by-step docs)

- **Cloudflare:** a free account and an API token, stored as a GitHub secret.
- **Slack:** create the app from the provided manifest. It needs chat posting, user info, DMs, file reading and Sign in with Slack.
- **Google Cloud:** a service account (calendar shared with it), a Google sign-in client for the dashboard, and the Calendar and Drive APIs enabled.
- **Slip folder:** share folder `1zMT1lmTU1eZRwcEn7xR7ctX7pmkGUt9G` with the service account as Editor. If that folder is in a **Shared Drive**, this works as is. If it's in someone's **My Drive**, the service account can't own files there. In that case the bot uploads as a team Google account instead, using a one-time sign-in token stored as a secret. SETUP.md will cover both cases.
- **GitHub:** a repo in `WHS-FRC-3467`, a fine-grained token with contents write access so dashboard saves can commit config, and the Cloudflare secrets.
- **Slack user groups:** the groups that count as the roster (e.g. `@students`). The bot needs permission to read user groups.

## 9. Privacy and security notes

- Student data, including permission slips with parent information, stays in D1 and a restricted Drive folder. Only allowlisted emails can view the dashboard.
- Every Slack request is signature-verified. QR codes are signed and time-limited. Admin actions are logged.
- Secrets are stored only as Cloudflare and GitHub secrets, never in the repo.

## 10. Resolved / remaining

- ✅ GitHub org: `WHS-FRC-3467`
- ✅ Slip folder: `1zMT1lmTU1eZRwcEn7xR7ctX7pmkGUt9G`. Both Shared Drive and My Drive are handled.
- ✅ No response: members of the configured Slack user groups.
- Timezone: `America/New_York` (still an assumption).
- Repo name: still needed.
- Creating the GitHub repo and pushing: I'll build and test everything locally first. Nothing is created or pushed to `WHS-FRC-3467` without your OK.
