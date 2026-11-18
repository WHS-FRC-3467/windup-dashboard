# Windup Dashboard (formerly Windham Watcher)

The team hub for FRC Team 3467, the Windham Windup. It started as **Windham Watcher**, an attendance
bot that reads the team Google Calendar, posts events to Slack with **I will attend / I will not
make it** buttons, and tracks who signed up, who changed their answer, who actually showed up
(rotating QR check-in) and who turned in a permission slip. It is now a hub of apps:

- **Windup Attendance**: the original bot and its dashboard pages.
- **Windup Transport**: buses, carpools and rides to events, with a no-login page for parents.
  It is off until an admin switches it on, and it never messages anyone while
  `transport.send_messages` is false.

**Dashboard:** <https://windham-watcher.team3467.workers.dev> ·
**Setup guide:** [docs/SETUP.md](docs/SETUP.md)

## Features

- **Weekly meetings** are posted one per meeting on a configurable day and time.
- **Competitions** (or any other event type) are posted a configurable lead time ahead to their own channel.
- **Live posts** show who is attending; they update when the calendar event changes or is cancelled.
- **Reminders** DM members of the roster's Slack user groups who haven't answered.
- **Response lock** closes answers a configurable time before the event. Admins can reopen responses for any
  event from the dashboard, even after it has started (open until it ends).
- **Permission slips** are uploaded as photos inside Slack and saved to a per-event folder in the team Shared Drive.
- **Check-in**: an admin displays a rotating QR code; students scan and sign in with Slack once.
- **Dashboard**: mentors sign in with Google (admin/viewer access lists); students sign in with Slack and
  see only their own RSVPs, hours, slips and rides. Events, activity log, per-person history, hours and
  attendance rate, CSV export, and a Settings page.
- **Transport**: sign-ups per event, buses with chaperones, carpools and student drivers with approval,
  waitlists, roll call, daily shuttles and mileage.

## How it runs

A single Cloudflare Worker (free tier) with a D1 (SQLite) database, deployed from this repo by
GitHub Actions on every push to `main`. A cron trigger runs every 5 minutes to sync the calendar,
publish posts and send reminders. The dashboard is a React app served by the same Worker.

```
src/
  index.ts          routes + cron entry
  apps/             hub app registry; Windup Attendance and Windup Transport
  config/           config schema (zod), loader (D1 + bundled config.yaml), private people lists
  slack/            Slack posts, button handling, reminders, roster
  google/           service-account auth, Calendar sync, Drive uploads
  jobs/             scheduler: sync, publish, reminders
  checkin/          rotating QR tokens, student check-in pages, Sign in with Slack
  slips/            permission slip prompts, upload modal, reminders
  api/              dashboard API, Google + Slack sign-in, CSV export, GitHub config commits
  db/ auth/ lib/    shared data access, sessions, helpers
dashboard/          React dashboard (Vite)
migrations/         D1 schema
config/config.yaml  settings (edited here or from the dashboard)
```

## Privacy

This repository is public, so it holds no personal data. Settings saved on the dashboard are committed
to `config/config.yaml`, **except** the people lists (`access.admins`, `access.viewers`,
`transport.coordinators`): those email addresses live only in the Worker's private D1 database.
Student data (Slack answers, check-ins, slip photos, rides) lives in D1 and the team Shared Drive,
never in the repo. Secrets live in Cloudflare and GitHub Actions secrets; see [docs/SETUP.md](docs/SETUP.md).

To report a security problem, please contact the team privately rather than opening a public issue.

## Setup

See **[docs/SETUP.md](docs/SETUP.md)**. The design is described in [docs/PLAN.md](docs/PLAN.md),
[docs/HUB_PLAN.md](docs/HUB_PLAN.md) and [docs/TRANSPORT_PLAN.md](docs/TRANSPORT_PLAN.md).

## Development

Conventions, architecture notes and gotchas for anyone (or any AI coding agent) changing the code
are in **[AGENTS.md](AGENTS.md)**. Claude Code also reads [CLAUDE.md](CLAUDE.md), which imports it.

```bash
npm install
npm test            # unit + integration tests (in-memory SQLite)
npm run typecheck
npm run dev         # local Worker on :8787 (needs .dev.vars)
```

## License

[MIT](LICENSE) © FRC Team 3467 (Windham Windup). Other teams are welcome to run their own copy.
