# Windham Watcher

Team 3467's event attendance bot. It reads the team Google Calendar, posts events to Slack with
**I will attend / I will not make it** buttons, and tracks who signed up, who changed their answer,
who actually showed up (rotating QR check-in) and who turned in a permission slip.

**Dashboard:** <https://windham-watcher.team3467.workers.dev> (Google sign-in) ·
**Setup guide:** [docs/SETUP.md](docs/SETUP.md)

- **Weekly meetings** are posted one per meeting on a configurable day and time.
- **Competitions** (or any other event type) are posted a configurable lead time ahead to their own channel.
- **Live posts** show who is attending; they update when the calendar event changes or is cancelled.
- **Reminders** DM members of the roster's Slack user groups who haven't answered.
- **Response lock** closes answers a configurable time before the event. Admins can reopen responses for any
  event from the dashboard, even after it has started (open until it ends).
- **Permission slips** are uploaded as photos inside Slack and saved to a per-event folder in the team Shared Drive.
- **Check-in**: an admin displays a rotating QR code; students scan and sign in with Slack once.
- **Dashboard** (Google sign-in, viewer/admin allowlists): events, activity log, per-person history,
  hours and attendance rate, CSV export, and a Settings page that commits changes to `config/config.yaml`.

## How it runs

A single Cloudflare Worker (free tier) with a D1 (SQLite) database, deployed from this repo by
GitHub Actions on every push to `main`. A cron trigger runs every 5 minutes to sync the calendar,
publish posts and send reminders. The dashboard is a React app served by the same Worker.

```
src/
  index.ts          routes + cron entry
  config/           config schema (zod) and loader (D1 + bundled config.yaml)
  slack/            Slack posts, button handling, reminders, roster
  google/           service-account auth, Calendar sync, Drive uploads
  jobs/             scheduler: sync, publish, reminders
  checkin/          rotating QR tokens, student check-in pages, Sign in with Slack
  slips/            permission slip prompts, upload modal, reminders
  api/              dashboard API, Google sign-in, CSV export, GitHub config commits
  db/ auth/ lib/    shared data access, sessions, helpers
dashboard/          React dashboard (Vite)
migrations/         D1 schema
config/config.yaml  settings (edited here or from the dashboard)
```

## Setup

See **[docs/SETUP.md](docs/SETUP.md)**. The design is described in [docs/PLAN.md](docs/PLAN.md).

## Development

Conventions, architecture notes and gotchas for anyone (or any AI coding agent) changing the code
are in **[AGENTS.md](AGENTS.md)**. Claude Code also reads [CLAUDE.md](CLAUDE.md), which imports it.

```bash
npm install
npm test            # unit + integration tests (in-memory SQLite)
npm run typecheck
npm run dev         # local Worker on :8787 (needs .dev.vars)
```
