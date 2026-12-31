# AGENTS.md: guide for coding agents working on Windup Dashboard

Windup Dashboard is FRC Team 3467's (Windham Windup) team hub. It began
as an attendance bot. It reads the team Google
Calendar, posts events to Slack with **I will attend / I will not make it** buttons, logs every
answer and change of answer, runs rotating-QR check-in, collects permission-slip photos into a
Shared Drive, and serves an admin/viewer dashboard. Product decisions and their rationale live in
[docs/PLAN.md](docs/PLAN.md); setup of the external accounts is in [docs/SETUP.md](docs/SETUP.md).

It is now **Windup Dashboard**, a hub of apps: **Windup Attendance** (the original product, pages
under `/attendance/*`), **Windup Transport** (`/transport/*`, parent pages at `/p/<token>`).
and **Windup Purchases** (`/purchases/*`: part requests, approvals, per-vendor carts, tracking,
spending, reimbursements) **Windup CAM** (`/cam/*`: G-code for the CNC router from DXF parts, staff only) and **Windup Pit** (`/pit/*`: pit
shifts, checklist, call to pit, pit status; its other half is the pit TV in `pit/`).
See [docs/HUB_PLAN.md](docs/HUB_PLAN.md), [docs/TRANSPORT_PLAN.md](docs/TRANSPORT_PLAN.md),
[docs/PURCHASES_PLAN.md](docs/PURCHASES_PLAN.md) and [docs/CAM_PLAN.md](docs/CAM_PLAN.md). Every app is also usable from Claude through
the **Claude connector**, an MCP server at `/mcp` with OAuth sign-in through the dashboard's Google login
([docs/MCP_PLAN.md](docs/MCP_PLAN.md)); each app offers its own tools.
Staff sign in with Google as **admin** or **mentor** (email lists `access.admins` / `access.viewers`, or
members of the Google Workspace groups in `access.admin_groups` / `access.mentor_groups`); **students sign
in with Slack** and see only their own data. Apps are switched on/off with `hub.apps.<id>.enabled` (Transport is off until switched on).
**Transport never sends a Slack message while `transport.send_messages` is false** (the default):
`dm()` and `dmQueue()` in `src/apps/transport/notify.ts` are its only send paths and both check it, and the
message jobs are skipped. Keep any new Transport message going through them: `dm()` sends one DM now,
in answer to something one person did; `dmQueue()` / `dmMany()` put DMs for several people in the DM
outbox (`src/slack/outbox.ts`), so a job or request stays under the 50-subrequest limit. "A ride implies attending"
(`src/apps/transport/attend.ts`) also does nothing while messages are off, because recording an RSVP
updates the Slack post and may DM a slip prompt.
**Purchases talks to vendor websites only through `vendorFetch()`** in
`src/apps/purchases/vendors/fetcher.ts` (honest user agent, per-host rate limit and daily cap,
circuit breaker on 429/403/5xx/bot pages, 1 h cache). Never add another path to a vendor, never
crawl a catalog (Shopify `/products.json` answers 429), and never fetch VendorDiff (we only link to it).
Purchases is off by default (`APPS_OFF_BY_DEFAULT`); students never see spending.
**Purchases never messages a requester while `purchases.send_messages` is false** (the default): `dmQueue()` in
`src/apps/purchases/notify.ts` is the app's only send path and checks it. DMs to the approvers in
`purchases.reminders.people` have their own switches and skip that check (`toApprovers`; only `reminders.ts` may pass it).
Requester DMs (approved, denied, shipped, arrived) go
through `notifyRequesters()` there, called from the dashboard API only, never from a connector tool.
DMs to the people who approve and order (`purchases.reminders`, private list `people`) come from `reminders.ts`,
never from a connector tool. The cron sends new requests however they were made (connector included), batched per
run, and an off-by-default daily digest of items waiting too long; an admin's "Send Slack reminder" button
(`POST /reminders/send`) sends everything waiting now.
**Windup CAM makes G-code that runs a machine.** The generator is PenguinCAM
(`WHS-FRC-3467/PenguinCAM`). It runs in one of two places, chosen by `camMode()` in
`src/apps/cam/service.ts`: with only the KV namespace `CAM_FILES` bound, in the signed-in person's
own browser ("browser mode", free plan; `src/apps/cam/browser.ts`, `dashboard/public/cam-boot.js`);
with the service binding `CAM` bound as well, in the separate stateless `windup-cam` Worker.
`CAM_FILES` is bound and holds the engine bundle; the `CAM` binding stays commented out in
`wrangler.toml` until windup-cam exists on Cloudflare (a missing binding fails the deploy). The
app answers "not set up" without `CAM_FILES`. A program computed in a
browser is accepted only in browser mode and only through `storeBrowserJob`/`checkBrowserResult`;
never loosen those checks or accept one while `CAM` is bound. Never weaken a generator check here, never
return a program to anyone but staff, and keep new CAM writes going through `src/apps/cam/ops.ts`.
CAM is off by default, sends no Slack messages, and its connector tools are off by default.
**Windup Pit sends one kind of Slack message**, "you're needed in the pit", only from `callToPit()` in `src/apps/pit/ops.ts`
and only while `pit.send_messages` is on and `pit.channel` is set (both off by default). It mentions one person from the
pit roster in a new message, on purpose, and refuses the same person twice within 2 minutes. No connector tool may reach it.
The pit computer signs in with its own key (`pit_devices`, hash only), which opens `/api/pit/device/*` and nothing else.
Pit is off by default.
The Slack app's display name is still "Windham Watcher" until it's renamed in Slack.

**Production:** https://windham-watcher.team3467.workers.dev (Cloudflare Worker + D1), repo
`WHS-FRC-3467/windup-dashboard`. **Every push to `main` deploys to production** via
`.github/workflows/deploy.yml` (validate config → typecheck → tests → build → D1 migrations →
`wrangler deploy`). Treat `main` as live: real students get Slack DMs from this bot.

**Names that still say `windham-watcher` on purpose:** the Cloudflare Worker name (it is the
production URL that Slack and Google OAuth point at), the D1 database name, the Google service
account and the Slack bot's display name. Renaming any of them is a coordinated change outside the
repo, so don't change them in code alone. Scripts and the deploy workflow address the database by
its binding (`wrangler d1 … DB`), not its name, so a team that copies the repo only edits
`wrangler.toml`.

**Other teams run copies of this repo** ([docs/SETUP.md](docs/SETUP.md)). Team 3467's name
and branding may stay hard-coded, but when you add a new team-specific value in code, add it to
the list in SETUP.md §11 ("Make it look like your team"). Tests read team values from the shipped
config rather than hard-coding 3467's.

## Commands

```bash
npm install
npm test                  # vitest, ~2 s; in-memory SQLite stands in for D1
npm run typecheck         # Worker + dashboard (two tsconfigs)
npm run validate-config   # checks config/config.yaml against the schema
npm run build             # builds the dashboard into dashboard/dist (served by the Worker)
npm run dev               # local Worker on :8787 (needs .dev.vars; see .dev.vars.example)
npm run db:migrate:local  # apply migrations to the local D1
npm run db:seed:local     # demo data + admin session cookie att_dash=demo-admin-session (LOCAL ONLY)
npm run dev:cam           # like dev, with the Windup CAM bindings (needs a local windup-cam; docs/CAM_PLAN.md)
npm run dev:cam:browser   # like dev, with only the CAM file store: CAM runs in the browser (docs/CAM_PLAN.md)
npx wrangler tail windham-watcher --format pretty   # live production logs, for debugging
```

Before saying a change is done, run `npm test`, `npm run typecheck`, `npm run validate-config`
and `npm run build`; these are exactly what the deploy workflow runs.

## Layout

| Path | What it is |
|---|---|
| `src/index.ts` | Hono app: routes + the 5-minute cron entry (`scheduled`) |
| `src/apps/` | **Hub app registry.** `types.ts` is the app contract (`HubApp`: Slack action/view handlers, cron jobs, optional API at `/api/<id>`); `index.ts` lists apps and checks ids are unique; `attendance/` wires up Windup Attendance, whose code still lives in the folders below |
| `src/config/schema.ts` | **The config schema (zod)**, shared by Worker, dashboard and CI. Defaults live here. |
| `src/config/load.ts` | Active config: D1 `config` table, refreshed from the bundled `config/config.yaml` when a deploy changes it, plus the private people lists |
| `src/config/people.ts` | People lists (access, transport coordinators) kept out of the public YAML |
| `src/db/` | Row types, RSVP recording and lock logic (`recordRsvp`, `isLocked`, `effectiveLockTime`) |
| `src/slack/` | Slack Web API client, Block Kit messages, button/modal handling, reminders, roster |
| `src/google/` | Service-account auth (WebCrypto JWT), Calendar listing, event matching, Drive uploads |
| `src/jobs/` | Cron: calendar sync, blackout dates, weekly/lead-time publishing, lock re-render |
| `src/checkin/` | Rotating QR tokens, student check-in pages (server-rendered HTML), Sign in with Slack |
| `src/slips/` | Permission slip prompt/modal/upload/reminders/verified DM; `form.ts` + `routes.ts`: the pre-filled permission form |
| `src/api/` | Dashboard JSON API, Google + Slack sign-in (`auth.ts`), `/api/me` for both (`hub.ts`), student API `/api/student/*` (`student.ts`), CSV export, GitHub commit of config |
| `src/auth/session.ts` | Sessions (cookies `att_dash` for mentors via Google, 14 days; `att_student` for students via Slack, 180 days; both renewed on use once past halfway, so only people who stay away the whole period sign in again; the outermost middleware `sessionCookies` in `src/index.ts` puts a renewed cookie on routes that return a raw `Response`), `requireMentor` / `requireAdmin` / `requireStudent`, audit log |
| `src/mcp/` | Claude connector: `server.ts` (JSON-RPC at `/mcp`, which tools a person sees), `oauth.ts` (`@cloudflare/workers-oauth-provider`, `/authorize` consent page, grants in KV `OAUTH_KV`), `api.ts` (`/api/mcp/connections` for Settings), `types.ts` (the tool contract), `jsonSchema.ts` (zod → JSON Schema) |
| `src/apps/purchases/` | Windup Purchases: `api.ts` (`/api/purchases`, contract in `types.ts`), `db.ts` (rows → DTOs), `ops.ts` (mutations), `spending.ts`, `treasurer.ts` (Treasurer tab: budget categories, month-end report, Booster approvals, WHS purchase orders), `files.ts` (Drive receipts), `tracking.ts` (17TRACK), `jobs.ts`, `reminders.ts` (DMs to approvers), `slack.ts`, `vendors/` (Shopify stores, REV feed, other stores, polite fetcher) |
| `src/apps/cam/` | Windup CAM: `api.ts` (`/api/cam`, contract in `types.ts`), `pages.ts` (the wizard and its calls at `/cam/x`), `ops.ts` (parts, jobs, KV bodies, size-based cleanup, Drive, the team CAM config), `service.ts` (client for the windup-cam Worker; `camMode`), `browser.ts` (browser mode: engine bundle from KV, boot page, checks on browser-computed results), `onshape.ts` (per-person Onshape OAuth, tokens encrypted in D1, import through windup-cam or, in browser mode, straight from Onshape; the panel shown inside Onshape, where a face is picked), `render.ts` (review pictures and checks, cached with the job), `zip.ts`, `mcp.ts` (11 `cam_*` tools; lengths in must carry a unit) |
| `src/apps/pit/` | Windup Pit, online half: `api.ts` (`/api/pit`; `/device/*` is for the pit computer's key, `/my` for students), `ops.ts` (shifts, checklist, sync, call to pit), `mcp.ts`. What the two halves send each other is in **`pit/shared/online.ts`**, the one file under `pit/` that the Worker uses, so a change to it deploys |
| `dashboard/` | React + Vite SPA (dark/gold team theme in `dashboard/src/styles.css`). `App.tsx` is the shell; each app's pages, nav and routes are in `dashboard/src/apps/<id>/` (registry `dashboard/src/apps/index.ts`); hub-wide pages (Home, Settings, Help) stay in `dashboard/src/pages/`. Every app's pages live under its `base` path (e.g. `/attendance/...`); `legacyPrefixes` redirect old URLs |
| `migrations/` | D1 schema, applied in order by the deploy workflow |
| `config/config.yaml` | Bot settings (event types, channels, schedules, access lists) |
| `test/` | Vitest suites; `test/helpers/d1.ts` (D1 shim) and `test/helpers/config.ts` (test config) |

## Windup Pit (`pit/`)

`pit/` is the half of Windup Pit that runs on the pit computer (Windows or Mac; keep both working) and shows on the TV. It is **not** part of
the Worker (except `pit/shared/online.ts`, the format both halves check against): it has its own `package.json`, tests and workflow (`.github/workflows/pit.yml`), and a push that only
changes `pit/` doesn't deploy. It uses `dashboard/src/styles.css` and `dashboard/public/logo.png`, so check
the pit screens when you change those. Setup and layout are in [pit/README.md](pit/README.md). Rules that must hold:

- **It never controls the robot.** `pit/robot` only subscribes to NetworkTables; never add publishing.
- **The pit test is run by robot code.** `pit/` only reads the report W8-Library publishes, and grades it. If the report's format
  changes, change `PitTest.java` there and `pitReportSchema` here together, and regenerate `pit/test/fixtures/`.
- **It never changes anything on the robot.** Logs are copied, never moved or deleted, and only while the robot is disabled.
- **It stops reading on the field.** With the FMS attached, only the topics that report that stay subscribed.
- **Each kind of data is changed on one side only**, so an outage can't cause a conflict: the dashboard owns shifts, the
  checklist's items and who can be called; the pit computer owns ticks, batteries, loans, pit tests and robot data.
- **Event data rules live in `pit/server/feeds/build.ts`.** Nexus doesn't behave as its schema suggests (played matches stay "On field"),
  so read the notes there before changing them, and keep `test/feeds.test.ts`, which rebuilds a whole event, passing.
- **`robot/logcheck/` decides what went wrong in a log.** It is a copy of the team's logcheck skill for Claude: keep the Python files the same in both. `report.py` runs it and measures the charts. If either changes, raise `VERSION` in `server/logReports.ts` so old logs get new reports.
- **Replays never need internet.** The viewer and the logs are served from the pit computer. Its files are installed by `npm run viewer`, not kept here.
- **Keys never reach the TV page or the logs.**
- **A call to pit is never retried.** A second try could ping someone twice.
- **Old robot data is never shown as current.** The server drops it after 3 seconds without a report.
- **The server listens on 127.0.0.1 only.**

## How the pieces fit

- **Cron (every 5 min)** → `runScheduledJobs`: sync calendars → roster bootstrap → **each app's
  `jobs` in registry order** (attendance: publish due events → re-render posts whose response lock
  passed → RSVP reminders → slip reminders) → hourly roster refresh → daily session purge. Each
  step is isolated in try/catch; the function must never throw.
- **Free-plan budget: 50 subrequests per invocation.** Every `fetch` and every D1/KV call counts (a
  `db.batch()` is one), and a Worker that goes over is cut off mid-run. So a cron step must not grow
  with the number of people or events: batch its D1 writes, and queue DMs instead of sending them
  (below). `publishDue` posts at most `MAX_PUBLISH_PER_TICK` events per run and leaves the rest for
  the next one; the roster refresh waits for a run that published nothing.
- **Free-plan CPU budget: 10 ms per request.** Going over answers error 1102 ("Worker exceeded
  resource limits"). Keep per-request work small: `getConfig` builds the config (YAML parse + schema
  check, several ms) once per isolate and rebuilds it only when the stored text or people lists
  change, so never parse `config.yaml` or other large text on a request path; cache what is fixed
  per isolate (imported HMAC keys, MCP tool schemas) at module level.
- **DM outbox** → a second cron trigger, every minute (`DM_OUTBOX_CRON` in `src/slack/outbox.ts`, listed in
  `wrangler.toml`), runs only `drainDmOutbox` (`src/slack/outbox.ts`): it sends up to 20 queued DMs
  with its own 50-subrequest budget. A DM is tried once; a row whose send may have happened is
  logged as failed and never re-sent (no duplicates), and a rate limit stops the run and retries
  the rest later. The two triggers must stay in step with the code that checks them.
- **Slack buttons** → `POST /slack/interactions` (signature-verified), then dispatched to the app
  that registered the `action_id` / modal `callback_id` (`src/apps/index.ts`). New apps prefix
  their ids with `<app id>:`; attendance keeps its original ids because posts already in Slack
  carry them. Slack needs a 200 within **3 seconds**: action handlers run after the ack, view
  handlers are awaited (keep them fast).
- **Adding an app** → `src/apps/<id>/index.ts` exporting a `HubApp`, listed in `src/apps/index.ts`;
  `dashboard/src/apps/<id>/index.tsx` exporting a `DashboardApp`, listed in
  `dashboard/src/apps/index.ts`. Apps own their folders, so subagents can work on one app each.
  **Every app, including future ones, also gets Claude connector tools**: `src/apps/<id>/mcp.ts` exporting
  `McpTool[]` (contract and rules in `src/mcp/types.ts`), set as `mcpTools` on the `HubApp`, plus a
  `test/mcp-<id>.test.ts`. Add the app's default to `MCP_APP_DEFAULTS` in `src/config/schema.ts` (default
  off if its tools read student data) and a line for it under `mcp.apps` in `config/config.yaml`.
- **Claude connector** → `/mcp` (POST, JSON-RPC, stateless) behind OAuth: Claude registers, the person
  signs in at `/authorize` with the dashboard's Google session (`/auth/google/login?redirect=…`), sees a
  consent page and gets a token bound to their email. On every call the role is re-read from config;
  `visibleTools` (`src/mcp/server.ts`) offers an app's tools only when `mcp.enabled` and
  `mcpAppAccess(cfg, id)` allow it, and `write` tools only to admins with `mcp.apps.<id>.write`. All
  connector paths answer 404 while `mcp.enabled` is false.
- **Dashboard** → same Worker serves `/api/*`, `/auth/*`, `/checkin*`, `/slack/*`, `/p/*`; everything else
  is the SPA from `dashboard/dist` (`wrangler.toml` `[assets]`, `run_worker_first`: add new server paths there).
- **Who sees what** → `/api/me` returns `kind: "staff"` (Google, on the access list) or `"student"`
  (Slack). Dashboard routes and tabs carry `audience: "staff" | "student" | "all"` (default staff);
  `dashboard/src/apps/visible.ts` filters apps by `me.apps` (enabled) and audience.
- **Staff roles** → `admin` or `mentor` (`Role` in `src/config/schema.ts`; the config list for mentors is
  still called `access.viewers`). Mentors read everything and may make part requests, add/refresh
  tracking, record manual check-ins (undoing only their own) and write roster review notes; everything else that changes data is
  admin-only. **Grant access with `resolveRole(env, cfg, email)`** (`src/auth/roles.ts`): it checks the
  lists and then Google Groups through the Admin SDK (`src/google/groups.ts`, acting as
  `access.groups_act_as` or `calendar_edits.act_as`), caching answers 15 min in D1 `group_member_cache`.
  `roleForEmail` reads the lists only; use it for config validation, never for an access check.
  Settings → Dashboard access → **Test group access** (`POST /api/config/groups/test`, `testGroupAccess`)
  asks Google directly and shows its error with a hint, which is the quickest way to debug group setup.
- **App switches** → `appEnabled(cfg, id)` (`src/config/schema.ts`). When an app is off, its
  `/api/<id>` and pages 404, its jobs and Slack handlers are skipped (`src/apps/index.ts`).
- **RSVP side effects** → `afterRsvpChange()` in `src/slack/rsvpClick.ts` (refresh post, slip
  prompt, then every app's `onRsvpChange`). Use it for any new place that records an RSVP.
  A new check-in (QR or manual) records "attending" (source `checkin`, accepted after the lock and
  logged late) unless they already said so: `attendFromCheckin` in `src/checkin/attend.ts`.
- **Cancelling** → calendar cancellations go through `cancelPublished` in `src/jobs/sync.ts`; admin
  cancels from the dashboard (`POST /api/events/:id/cancel`, `/reinstate`) go through
  `src/slack/cancel.ts`, which sets `cancelled_by` (sync then skips the row), reuses
  `announceCancellation`, optionally renames the Google Calendar event (`calendar_edits`,
  `src/google/calendarEdit.ts`, domain-wide delegation as `act_as`; the only calendar write the bot
  makes), and calls every app's `onEventCancelled`. Anything that counts attendance must
  skip `status = 'cancelled'` events (check-in rows are kept so reinstating restores them).
- **Not Productive** → an admin can mark a check-in Not Productive on the event page
  (`PUT /api/events/:id/checkins/:userId/not-productive`, columns `checkins.not_productive_by/_at`).
  The person stays checked in and attended, but the event credits **no hours**; hours are counted only
  in `computePeopleStats` (`src/api/data.ts`), so new hour totals must go through it. The mark is
  staff-only: the student API sends `notProductive: null`. Undoing the check-in removes the mark.
- **Roster review and varsity letters** → `/attendance/review` (`src/api/review.ts`, `src/lib/review.ts`, config
  `roster_review`): each student's core attendance per month of the season, flagged below `threshold` once the month
  ends (only members of `roster_review.usergroups`, else `roster.default_usergroups`, so mentors are left out: `reviewedUserIds`), staff-only notes per student per month (D1 `roster_notes`, migration 0028; **mentors may write them**, since
  check-ins are held by two mentors; never sent to the student API or the connector), and membership / varsity
  letter progress. Counts come from `computePeopleStats` with `buckets: reviewBuckets(cfg)` (month, season and the
  season's letter-hours window), so they follow the same rules as hours. District Events, fundraisers and outreach
  are check-ins at event types with `kind` (narrowed by `kind_title_contains`), never Not productive ones.
  Leadership (per season) and seasons before Windup are admin-entered (`leadership_marks`, `prior_seasons`).
  Students see their own progress (`/api/student/overview` → `progress`), never notes.
- **Core, bonus and volunteer hours** → each event type has `hours_category` (`core` default, `bonus`, `volunteer`;
  `hoursCategory()` in `src/lib/hours.ts`). `computePeopleStats` splits `hours` (the total) into `coreHours`,
  `bonusHours` and `volunteerHours`; only core events are eligible for attendance rate, so missing an optional
  bonus event (drive-team-only, extra Sunday meetings) or volunteer event never counts against anyone. The Slack
  post and the student's My events page say an event is optional.
- **Config flow** → Settings page saves to D1 (applies immediately) **and commits
  `config/config.yaml` to GitHub**, which triggers a deploy. Editing the YAML in the repo works
  too; on deploy the bundled file replaces the active config if its hash changed.
- **People lists stay private** → the repo is public, so `access.admins`, `access.viewers`,
  `access.admin_groups`, `access.mentor_groups`, `transport.coordinators`, `purchases.reminders.people` and the single value
  `access.groups_act_as` (emails) are kept in the D1 table `private_people`, not in the committed
  YAML. `getActiveConfig` merges them in (the Settings page sees and edits them as usual);
  `saveActiveConfig` stores them there and empties them in the YAML it stores and commits
  (`src/config/people.ts`). Lists written in the repo YAML are merged in too (first-admin bootstrap).
  Never commit personal data (emails, names, phone numbers) to the repo; a new setting that holds
  any belongs in `PEOPLE_PATHS` or another private table.

## Rules and conventions

- **Pull before you push.** The dashboard commits config changes to `main` on its own
  (`config: update from dashboard`; the message names no one, because the repo is public). Always `git fetch` and `git pull --rebase` before
  pushing, and keep both sides' edits when `config/config.yaml` conflicts.
- **`main` is protected by two GitHub rulesets.** Nobody can force-push to it or delete it. Changes go
  in through a pull request whose CI `check` job (`.github/workflows/ci.yml`) passes; no approval is
  required. Repo admins can bypass the PR rule, which is what lets the dashboard's config commits
  (fine-grained PAT `GITHUB_TOKEN`, owned by an admin) reach `main`. If that token is ever replaced,
  it must belong to a repo admin, or Settings saves will stop committing. Work on a branch and open a PR.
- **Config changes start in the schema.** New setting → add it to `src/config/schema.ts` with a
  default (so existing YAML stays valid), document it in `config/config.yaml`, expose it on the
  Settings page (`dashboard/src/pages/Settings.tsx` or `dashboard/src/settings/EventTypeEditor.tsx`,
  which edit YAML via `yamlDoc.ts` and preserve comments), and add a test.
- **DB changes are new migration files** (`migrations/000N_name.sql`), never edits to old ones.
  Add new columns to `src/db/types.ts` as optional. Apply locally with `npm run db:migrate:local`.
  The deploy workflow applies them to production.
- **Times**: store ms since epoch (UTC). Do calendar math in `cfg.timezone` with luxon (see
  `src/jobs/plan.ts`, `src/lib/time.ts`); the test suite covers DST transitions.
- **All-day events** (competitions) start at local midnight and have an exclusive end date:
  check-ins are never "late"; hours credit `all_day_hours_per_day` per day (`src/lib/hours.ts`).
- **Blackout entries** like "NO 3467 Meeting (Elections)" are never posted; they cancel that
  type's events on those dates (`src/jobs/blackout.ts`).
- **Response lock**: use `isLocked` / `effectiveLockTime` (they honor admin reopen/close
  overrides), not `lockTime`, which is the raw schedule.
- **Slack messages**: never post a *new* message containing `<@U…>` mentions of the attendee
  lists (it pings everyone); post without names, then `chat.update` (see `publishEvent`).
  Escape user/calendar text with `esc()` in `src/slack/blocks.ts`.
- **Slack event posts are "panels"**: the title header is a normal block, everything else goes in
  one message attachment with a gold `#FFC000` bar (red when cancelled); see `toPanelMessage` in
  `src/slack/blocks.ts`. Always send `attachments` with `chat.update` (or `[]` to clear them).
- **Pre-filled permission form** (`src/slips/form.ts`, config `slips.form`): for slip-required events, the blank
  fillable form in `dashboard/public/forms/` (the UNH 4-H Activity Youth Permission and Release Form, read through
  `ASSETS`) is filled with the event's name, dates, address and transport plan (from Windup Transport, else
  `slips.form.no_transport`), or an admin's wording (`events.slip_form_text`, migration 0029). The slip prompt and My
  events link to the student's own copy at `/slips/form/:eventId?u=&s=` (signed, no sign-in, so a parent can open it);
  staff download it at `/api/events/:id/slip-form`. Text goes through `pdfSafe()` (the form's font is Windows-1252 only).
  Signed copies still come back through the slip upload, so slip coverage is unchanged.
- **Permission slips are for the roster only**: anyone can RSVP and is tracked, but only members
  of the type's audience user groups are asked for slips, reminded, or counted as missing
  (`slipRequiredFor` in `src/slack/roster.ts`; if the roster is empty, everyone is asked).
- **Activity feed** merges `response_log` (RSVPs), `slip_log` (uploads and mentor actions) and,
  only with `?dms=1` ("Show bot DMs"), `dm_log`. Record new slip actions with `logSlip()`.
  Pagination uses a string cursor `<at>_<r|s|d>_<id>`.
- **Staff email → Slack id goes through `src/auth/staffSlack.ts`** (`staffSlackIds` for DMs, one query;
  `staffSlackFor` with name and source). A mentor's Slack account is their link in `staff_slack_links`
  (migration 0027), made by them (account menu → **Connect Slack**: Sign in with Slack while signed in
  with Google, `/auth/slack/link`, state kind `slack_link` bound to their email, sharing Slack's one
  callback `/checkin/auth/slack/callback`, which links and creates no student session) or by an admin
  (Settings → Dashboard access → Staff Slack accounts, `/api/config/staff-slack`); otherwise the one
  roster account with the same email. Never look up `slack_users.email` directly for staff.
- **Every DM goes through `SlackClient.postDm`**, which logs it (sent or failed) to `dm_log`. Pass a
  `DmMeta` (`{ kind, eventId }`, kinds and labels in `src/slack/dmLog.ts`); add a kind there for a
  new kind of DM. Don't DM with `chat.postMessage` directly, or it won't show in the Activity feed.
- **Slack test messages** (Settings → General): an admin saves one Slack member id as the test recipient and
  sends it sample DMs (`src/slack/testDm.ts`, `/api/config/test-dm`, DM kind `test`). It is the one place that
  messages someone regardless of every app's switches, and it only ever messages that saved account. The id
  lives in the D1 table `private_settings` (migration 0026), never in the config YAML, the audit detail or the repo.
- **A DM to more than a few people is queued, not sent**: build `QueuedDm[]` and call `queueDms()`
  (`src/slack/outbox.ts`, table `dm_outbox`); the outbox run sends and logs them within a minute or
  two. RSVP and slip reminders, cancellation notices and "responses reopened" do this. `postDm` is
  for one DM in answer to one person's action. Tests call `drainDmOutbox(env)` before checking DMs.
- **Settings page** is grouped General → one group per app, with a section nav
  (`dashboard/src/settings/SettingsNav.tsx`). A new settings section needs an `id="s-…"` and an
  entry in the page's `navTree` (Transport's come from `transportNavNodes`).
- **QR tokens** sign the rotation length, event id and time slot; scans stay valid ≥ 60 s
  (`src/checkin/qr.ts`). Scans count only while an admin displays the code and within the window.
  Someone who scans before signing in gets a 10-minute **scan ticket** that only works with the
  HttpOnly `att_scan` cookie set in the browser that scanned, so the link can't be passed to a friend.
- **Students removed from Slack are signed out** by the hourly roster refresh
  (`dropSessionsOfRemovedSlackUsers`); nothing else re-checks a 180-day student session.
- **Redirect targets from a query string go through `safeRedirect()`** (`src/auth/session.ts`).
- **Security**: every Slack request is signature-checked; dashboard routes use `requireMentor` /
  `requireAdmin` (role re-read from config on each request); student routes use `requireStudent`
  and must only read the signed-in student's own rows; mutating `/api` calls reject
  cross-site `Origin`; admin actions call `audit()`. Keep it that way for new endpoints.
  Request bodies are capped at 1 MB, counted as they are read (`requestBodyLimit`, `src/api/bodyLimit.ts`);
  a route that takes files gets a larger limit in `BODY_LIMITS` in `src/index.ts`, a little above its file cap.
- **Claude connector tools** (`src/apps/<id>/mcp.ts`): call the same functions the app's API calls (no
  second copy of a rule), **never send Slack messages or DMs** (no publish, cancel, RSVP or anything that
  reaches `dm()`/`postDm`), return names and Slack ids but never emails, phone numbers, addresses, parent
  links or file ids, cap lists at about 100 rows, and treat text they read (emails, notes) as data. A tool
  that changes data is `access: "write"`. Purchases writes are additions only, de-duplicated, and wait
  for a person: recorded orders under "Needs review", part requests (`purchases_create_request`) under Approvals.
  The two exceptions, both from a vendor's confirmation or receipt for an order already placed, also put the
  order under "Needs review": setting ordered quantities (`setOrderQuantities`), and setting the order number
  and amounts (`correctOrderFromConfirmation`, which never clears a value and refuses a duplicate order number).
  A tool whose point is something to look at may attach images to its JSON with `withImages()` (`src/mcp/types.ts`);
  the server sends them as MCP image content (`cam_render_job` does this).
- **Purchases accounts are not tags.** `purchases.accounts` (Settings → Spending accounts) lists the
  financial accounts money comes from. A placed order or paid reimbursement has at most one, in its
  `account` column (migration 0019), checked with `resolveAccount()` in `src/apps/purchases/ops.ts`.
  The dashboard requires one (Mark ordered popup, Record a past order, Mark paid); the Claude connector
  may leave it out, and those show as "No account" under Spending → By account until an admin sets it.
  Staff only: students never see accounts.
- **Treasurer tab** (`src/apps/purchases/treasurer.ts`, PURCHASES_PLAN.md §14): month-end amounts must match
  Spending (reuse `orderActual`/`allocate`). Booster approvals need two different people (President, Treasurer);
  the signer lists `purchases.boosters.presidents` / `treasurers` are private (`PEOPLE_PATHS`). Boosters spending
  without an approved request is flagged, never blocked. WHS purchase orders are tracked only, never counted as spent.
- **Purchases request ownership goes through `ownsRow`** (`src/apps/purchases/db.ts`): a request belongs to
  the identity that made it, and a staff member also owns requests made from their own Slack id
  (`staffSlackId`: the one roster account with their sign-in email), so Slack-made requests show under My requests.
- **Secrets** live only in Cloudflare (`wrangler secret put`) and GitHub Actions secrets. Never
  commit `.dev.vars`, keys or tokens. `npx wrangler secret list` shows which are set.
- **Dashboard style** follows team3467.org: dark only, gold `#FFC000` accent, headings
  Roboto 900 italic in `#FFD700`. Reuse the CSS variables in `styles.css`; keep body text at
  ≥ 4.5:1 contrast and the QR code black-on-white.
- **Phones**: phone-width rules (≤ 640 px) live in `dashboard/src/mobile.css`, loaded after `styles.css`.
  A wide table gets class `table-stack` and a `data-label` on each `<td>` (`stack-title` on the row's name
  cell) so it becomes one card per row on phones; purchases tables use `pu-table` the same way. Fields are
  16 px on phones (no iPhone zoom) and buttons at least 40 px tall. Check a UI change at 390 px wide too.

## Testing patterns

- Tests run in Node with `test/helpers/d1.ts`, a D1 shim over `node:sqlite` with all migrations
  applied. `makeEnv()` gives an Env with fake secrets; `insertEvent()` and `seedConfig()` set up data.
- Mock other modules with `vi.mock(...)`. When you add an export that a route imports, add it to
  the existing `vi.mock` factories in `test/api.test.ts` and `test/reopen.test.ts`, or those suites fail.
- Mock Slack/Google HTTP by stubbing global `fetch` (see `fakeWorld()` in `test/slips.test.ts`).
- Claude connector tests: `makeEnv()` includes an in-memory KV (`test/helpers/kv.ts`) for `OAUTH_KV`, and
  `vitest.config.ts` aliases `cloudflare:workers` to a stub. `test/mcp.test.ts` runs the whole OAuth
  flow; app tools are tested by calling `tool.run(ctx, tool.input.parse(args))` (`test/mcp-<id>.test.ts`).
- Sessions in tests: insert a `sessions` row (kind `google` + email → `cookie: att_dash=<id>`;
  kind `slack` + Slack user id → `cookie: att_student=<id>`). See `test/student.test.ts`.

## Local preview

`npm run db:migrate:local && npm run db:seed:local && npm run dev`, open http://127.0.0.1:8787,
set `document.cookie = "att_dash=demo-admin-session; path=/"`, reload. To see the student view,
clear that cookie and insert a `sessions` row with kind `slack` for a seeded user (e.g. `U01`)
with `npx wrangler d1 execute DB --local --command "…"`, then set `att_student=<id>`. Slack/Google calls fail
locally with fake secrets; that's expected (pickers fall back to typing ids).

## Troubleshooting production

Run `npx wrangler tail windham-watcher --format pretty` and reproduce. The
[docs/SETUP.md](docs/SETUP.md) troubleshooting table lists known errors: Google API not enabled,
service account missing from the Shared Drive, Slack 2FA needed to create apps, and others.
